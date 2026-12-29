---
description: A sync batch that arrives while a local transaction is open now waits for the transaction to end. Before, the commit could overwrite the incoming edit with the old value, and a rollback could leave an uncommitted value in the table.
architecture: docs/sync-transactions.md
files:
  - packages/quereus/src/core/database.ts   # `acquireExecMutexOutsideTransaction`, `_holdingMutex`, `runOutsideTransaction`, `_isExplicitTransaction`, `refreshAllMaterializedViews`, `exec`
  - packages/quereus/src/core/database-transaction.ts   # `whenTransactionEnds`, `stopWaitingForEnd`
  - packages/quereus/src/core/database-external-changes.ts
  - packages/quereus/src/core/database-internal.ts   # `IngestExternalRowWriteOptions`
  - packages/quereus/src/common/types.ts   # `OutsideTransactionOptions`
  - packages/quereus-sync/src/sync/store-adapter.ts   # the five waiting calls
  - packages/quereus-sync/src/sync/transaction-wait.ts   # the 10-second warning (new)
  - packages/quereus-sync/src/sync/local-write-tracker.ts, packages/quereus-sync/src/sync/protocol.ts, packages/quereus-sync/src/sync/manager.ts, packages/quereus-store/src/common/store-table.ts   # comments only
  - packages/quereus/test/outside-transaction.spec.ts   # new
  - packages/quereus-sync/test/sync/concurrent-apply.spec.ts, packages/quereus-sync/test/sync/snapshot-bootstrap.spec.ts
  - docs/sync-transactions.md, docs/usage.md, docs/mv-ingestion.md, packages/quereus-sync/README.md
difficulty: medium
---

# What was built

**Engine.**

- `Database.runOutsideTransaction(work)` (public) waits until no transaction is open, then runs `work` holding the execution mutex. It opens no transaction, and `work` must not call the engine.
- `exec`, `ingestExternalRowWrite` and `refreshAllMaterializedViews` take `outsideTransaction`, off by default. With it, the refresh lists the views after the wait.
- The wait is a loop: take the mutex, look, and if a transaction is open, register for its end, release the mutex, wait, and try again. `TransactionManager.whenTransactionEnds()` resolves in `resetToAutocommit`, which every end of a transaction passes through, and when the database closes. After a close, the next try finds the database closed and rejects.
- The option is not on `ingestExternalRowChanges`. It has a type of its own, `IngestExternalRowWriteOptions`, because that caller has already written and waiting would no longer help.
- `withExecMutex` in `database-external-changes.ts` was a copy of `holdingMutex`; both are now `Database._holdingMutex`.

**Sync adapter.** Row writes, snapshot row writes, the decision about replicated DDL, the DDL itself and the last view refresh all wait. Each goes through `reportingTransactionWait`, which logs one warning when a transaction is found open after 10 seconds.

# How to check it

Row `(1, 0, 0)` on both devices. On A: `begin; update … set a = 1`. B's `b = 9` arrives. After `commit` A has `(1, 1, 9)`, after `rollback` `(1, 0, 9)`, and A's records say the same.

# Tests added

`concurrent-apply.spec.ts`:

- Commit and rollback, each on the plain store and on the isolated one: the row and the records after the transaction ends. The two plain-store cases failed before the change. **The two isolated cases already passed**, because `bug-a-commit-writes-back-columns-its-transaction-did-not-change` landed first; the ticket asked for them.
- Replicated DDL waits, and the decision is taken on the schema the transaction leaves: the transaction adds the same column, so the DDL must then be found applied. Failed before.

`snapshot-bootstrap.spec.ts`:

- A snapshot flush waits, for commit and for rollback. The rollback half failed before. The commit half passed then only because the test did not yet let the flush run before the commit; I added that pause with the fix, so that half was not seen to fail.

`outside-transaction.spec.ts` (engine):

- `runOutsideTransaction` waits for commit and for rollback, and again for a second transaction whose `begin` was already queued.
- `exec` keeps its rows when the transaction it waited for rolls back, with and without `transaction: true`.
- `ingestExternalRowWrite` waits with the option, and does not wait without it.
- The refresh includes a view created during the wait.
- `close()` during the wait rejects the call, and its work never runs.

# Known gaps

- **The warning has no test.** It would need 10 seconds or a fake clock. I ran it once by hand with a transaction open for 21 seconds: one warning.
- **DDL: decision and execution are two holds of the mutex.** A transaction that begins between them and changes the same object has its own DDL marked remote and not recorded. As the ticket asked, this is a `NOTE:` at the site in `applySchemaChange`.
- **A `begin` always queued ahead** would keep a batch waiting. `NOTE:` at `acquireExecMutexOutsideTransaction`.
- **An abort signal** given to `exec` with the option is checked only after the wait, as it already is for the mutex. `docs/usage.md` says so.
- **Not looked at further:** before it writes, an apply sorts its changes by the current catalog (`change-applicator.ts`), and that can include uncommitted DDL of an open transaction. From reading only: a batch for a table that an open transaction has dropped would be treated as a batch for an unknown table, even if the transaction then rolls back. I did not run it and filed nothing.

# The ticket's open questions

- *Does a caller here await `applyChanges` inside a transaction?* I searched the sync, sync-client, coordinator and web packages for transaction starts and found none that does.
- *Does the browser client keep a transaction open while the user is idle?* The only programmatic one in `quoomb-web` is the CSV import, which ends it. The bundle export and import (`quereus-bundle`) also open one for as long as they run. But that app runs the user's own SQL, so a typed `begin` with no `commit` stops incoming changes until it ends, with the warning in the console.

# Filed

`backlog/bug-a-row-outlives-a-snapshot-when-an-open-transaction-had-deleted-it`: the snapshot defect the ticket said needs its own ticket. I reproduced it on this tree.

# Validation

All passing: every package's tests (the engine's run in parts, with `performance-sentinels` on its own), the two engine specs that read the store-mode flag (`logic` and `numeric-canonical`) in store mode, lint, `docs:check`, the library build and the three app builds, every package's typecheck, and `bench:gate`.

Not run: the four `*-strict` legs of the engine tests.
