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
  - packages/quereus-sync/src/sync/unrecorded-rows.ts, packages/quereus/src/runtime/emit/ddl-transaction-policy.ts, packages/quereus/src/runtime/emit/alter-table.ts   # use `_isExplicitTransaction` (review)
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
- **A transaction that drops or renames a table during the wait** makes the waiting batch fail; see the review findings.

# The ticket's open questions

- *Does a caller here await `applyChanges` inside a transaction?* I searched the sync, sync-client, coordinator and web packages for transaction starts and found none that does.
- *Does the browser client keep a transaction open while the user is idle?* The only programmatic one in `quoomb-web` is the CSV import, which ends it. The bundle export and import (`quereus-bundle`) also open one for as long as they run. But that app runs the user's own SQL, so a typed `begin` with no `commit` stops incoming changes until it ends, with the warning in the console.

# Filed

`backlog/bug-a-row-outlives-a-snapshot-when-an-open-transaction-had-deleted-it`: the snapshot defect the ticket said needs its own ticket. I reproduced it on this tree.

# Validation

All passing: every package's tests (the engine's run in parts, with `performance-sentinels` on its own), the two engine specs that read the store-mode flag (`logic` and `numeric-canonical`) in store mode, lint, `docs:check`, the library build and the three app builds, every package's typecheck, and `bench:gate`.

Not run: the four `*-strict` legs of the engine tests.

## Review findings

**Checked.** The whole implement diff, then: that every end of a transaction reaches `resetToAutocommit`; the wait loop against queued callers, `close()` and implicit transactions; whether anything that runs inside a statement, a commit or the commit chain waits for the apply queue (nothing does, so a waiting apply cannot block the transaction it waits for); whether a commit made during the wait reaches the local-write tracker; every caller of the external-write calls; and the docs the change touches or should have touched.

**Settled: the case the implementer had not run.** I ran temporary tests on the plain and the isolated store: drop table, rename table, drop column, rename column and delete, each before and during the wait, each ended by commit and by rollback, plus create table and add column with a rollback. Schema changes survive a rollback in both compositions (their modules do not claim transactional DDL). So the catalog an apply reads never holds DDL that a rollback takes back, and the suspected loss does not happen. Row deletes behave correctly in all combinations.

**Fixed in this pass (minor).**

- The comment in `applySchemaChange` said an open transaction "could still take back" a table or column. It cannot, as above; it can still add, drop or rename one. Corrected.
- "Is an explicit transaction open" was written three times. `isExplicitTransactionOpen` in `ddl-transaction-policy.ts` is gone, and its callers and `unrecorded-rows.ts` now use the new `Database._isExplicitTransaction`.
- `docs/sync-transactions.md` did not say what happens when the transaction drops or renames a table that the waiting batch writes to: the apply fails with "Table not found for external write". Sent again, the batch takes the unknown-table route (observed for the drop). Before this ticket the window for this was one apply; now it is the length of the transaction. Nothing is lost, so this is documented and not filed.

**Filed.** Nothing new. The implementer's `bug-a-row-outlives-a-snapshot-when-an-open-transaction-had-deleted-it` is a separate defect at a separate site and stands as written.

**Tripwires.** None added. The implementer's two `NOTE:` comments are in the right places: the starvation case at `acquireExecMutexOutsideTransaction`, and the two mutex holds in `applySchemaChange`.

**Tests.** None added or cut. Each new test covers one behaviour through real modules. The 10-second warning stays untested: it only logs, and a test would need a fake clock.

**Validation.** Passing after the edits: library build, `docs:check`, lint, typecheck, every package's tests, and the engine suite in store mode. Not run: the app builds, `bench:gate` and the four `*-strict` legs.
