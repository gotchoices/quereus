---
description: When the browser has no storage space left, or stops a write for another reason, saving used to wait for ever and freeze the database. It now fails with the browser's error, the change is undone, and the database can be used further.
architecture: docs/store.md
files:
  - packages/quereus-plugin-indexeddb/src/store.ts   # `transactionDone`, `queueAllOrAbort`, and the four writers that use them
  - packages/quereus-store/src/common/store-table-base.ts   # `scheduleStatsFlush`, `flushStatsOrLog`, `disconnect`, `dispose`
  - packages/quereus-store/src/common/store-module.ts   # `closeAll`, `finishSession`
  - packages/quereus-plugin-indexeddb/test/write-abort.spec.ts   # new
  - packages/quereus-store/test/stats-persistence.spec.ts   # last describe block
  - docs/store.md   # § IndexedDB Backend, § Statistics
repro: verified
severity: crash
likelihood: edge-case
difficulty: easy
---

# What was wrong

When the browser refuses a transaction at commit, it fires only `abort`. The four IndexedDB writers listened for `complete` and `error`, so their promise never settled and the commit kept the execution mutex. A commit that did fire `error` rejected with `null`, because `tx.error` is set only at the abort.

# What changed

**`packages/quereus-plugin-indexeddb/src/store.ts`**

- `transactionDone(tx)` resolves on `complete` and rejects on `abort` with `tx.error`, or with `Error('IndexedDB transaction aborted')` when that is null. `put`, `delete`, the single-store batch and the multi-store batch await it. The report to other tabs (`onWritten`) comes after it, so an aborted write is not reported.
- `queueAllOrAbort(tx, queue)` aborts the transaction and rethrows when a request throws while a batch is being filled. Before, the operations queued ahead of it were committed.
- A batch still keeps its operations after a failure and clears them after a success.

**`packages/quereus-store`**

- `scheduleStatsFlush()` replaces the two copies of the background save. It, `disconnect` and `dispose` use `flushStatsOrLog()`, which logs a failure with `console.warn`. `saveStatistics` and the column rename still await `flushStats` and get the error.
- `StoreModule.closeAll()` closes the provider in a `finally`; the session's last writes moved to `finishSession()`.

# Differs from the ticket

The ticket says `analyze` keeps the error. `StoreTable.saveStatistics` does reject, but the engine catches that by contract (`saveStatisticsIfSupported` in `packages/quereus/src/runtime/emit/analyze.ts`), logs it to the debug log, and `analyze` succeeds with its statistics in memory only. That contract was left alone, and `docs/store.md` describes it.

# Tests added

`write-abort.spec.ts` (each test limited to 2 s):

- `put`, `delete`, single-store batch, multi-store batch: each rejects with an `Error` when the transaction aborts after its requests succeeded, and the stored data is unchanged.
- Single-store and multi-store batch whose second operation throws `DataCloneError`: the first operation is not stored.
- With a `Database` on top: the insert fails, its row is absent, and the next `select` and `insert` work.

`stats-persistence.spec.ts`, § "a row count that cannot be saved", with a statistics store that rejects every `put`:

- 200 inserts in two transactions, a `select` and a `drop table` all succeed, and each failed save is logged once.
- `closeAll` closes the provider when the catalog writes fail, and the caller gets that error.

# Validation

- All workspace test suites pass, as do the type checks of the two changed packages. `yarn test:store` was not run.
- The ticket's reproduction script was run once against the new code, on the plain store module and behind the isolation layer. Both gave `rejected: QuotaExceededError` for the commit; then `select` returned only row 1, and `delete` and `close` resolved. The script is not kept.
- The new tests were not run against the old code. That they fail there is inferred from the cause.

# Known gaps

- A real browser's quota error is not covered; `feat-indexeddb-real-browser-smoke` (blocked) is the place for it.
- The injected abort in `write-abort.spec.ts` leaves `tx.error` null, so those tests see the fallback error. Passing on the browser's own error was checked only by the script above.
- If the last writes and `provider.closeAll()` both fail, the caller of `StoreModule.closeAll()` sees only the second error.
- If `closeAll` fails while reading the record of stale views, before the last writes, the provider is closed but the module still listens for schema changes and keeps its tables.
- `dispose` still does not wait for a background save already running: `debt-store-table-dispose-awaits-inflight-stats-flush` (backlog).
