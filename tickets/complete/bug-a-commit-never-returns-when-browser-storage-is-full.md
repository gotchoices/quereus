---
description: When the browser has no storage space left, or stops a write for another reason, saving used to wait for ever and freeze the database. It now fails with the browser's error, the change is undone, and the database can be used further.
architecture: docs/store.md
files:
  - packages/quereus-plugin-indexeddb/src/store.ts   # `transactionDone`, `queueAllOrAbort`
  - packages/quereus-store/src/common/store-table-base.ts   # `scheduleStatsFlush`, `flushStatsOrLog`
  - packages/quereus-store/src/common/store-module.ts   # `closeAll`, `stopListening`, `finishSession`
  - packages/quereus-plugin-indexeddb/test/write-abort.spec.ts
  - packages/quereus-store/test/stats-persistence.spec.ts   # last describe block
  - docs/store.md   # § IndexedDB Backend, § Statistics
---

# What was done

- The four IndexedDB writers (`put`, `delete`, single-store batch, multi-store batch) settle on the transaction's `complete` or `abort` event. A refused commit fires only `abort`, which nothing listened for, so the commit never returned and kept the database locked.
- A batch in which one request throws while it is being queued is aborted. Before, the operations queued ahead of the bad one were stored.
- A row count that cannot be saved is logged and no longer fails the insert, select or drop that triggered the save.
- `StoreModule.closeAll()` closes the provider even when its last writes fail.

# Review findings

**Correctness of the writers — no defect found.** Read all four, the `AtomicBatch` wrapper and `CachedKVStore`. Handlers are attached before control returns to the event loop; the cache is updated and other tabs are told only after a commit; batches keep their operations on failure. No other source file opens a write transaction on IndexedDB. The renaming of object stores handles `abort` already, and the reads settle on their requests.

**Tests — all nine are needed, none added or cut.** The implementer had not run them against the old code. Run against the pre-fix sources, all nine fail: the four writers with a timeout, the two batches with the first operation stored, the insert test, and both statistics tests.

**Fixed here (minor):** a `closeAll` that failed before its last writes closed the provider but kept the schema listener and the tables. It now always releases them (`stopListening()`, and the `finally` block in `closeAll`). No test was added for this.

**Filed (major):** `bug-browser-storage-stays-unusable-after-the-browser-closes-it` (backlog). When the browser itself closes the connection, the manager keeps handing out the dead one. It existed before this ticket and was found by reading, not by running.

**Left as is:**
- If the last writes and `provider.closeAll()` both fail, the caller sees only the second error. Both report the same failed close, so nothing is hidden about whether it worked.
- After a failed save of the row count, closing without further changes to the table does not try again. The count is an estimate, and retrying after every scan would log on every query while the disk is full.
- A background save still running when a table is dropped: `debt-store-table-dispose-awaits-inflight-stats-flush` (backlog).
- A real browser's quota error: `feat-indexeddb-real-browser-smoke` (blocked).

**Tripwires — none.** Nothing found was conditional on a later change.

**Docs — accurate.** The additions to `docs/store.md` match the code, including that `ANALYZE` succeeds when its statistics cannot be saved.

**Validation.** Every workspace test suite, `yarn lint` and the type check of `@quereus/store` pass with the review's edit in place. `yarn test:store` was not run.
