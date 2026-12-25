---
description: Two devices sync. On one of them a transaction is open when an edit from the other arrives. The commit writes the old value back over the edit, while the sync record says that the edit is stored, so the devices stay different. If the transaction is rolled back instead, one of its uncommitted values can stay in the table.
architecture: docs/sync-transactions.md
files:
  - packages/quereus-sync/src/sync/store-adapter.ts   # the bootstrap write (228), the seam call (245), the view refresh (373), replicated DDL (1235)
  - packages/quereus-sync/src/sync/local-write-tracker.ts   # the NOTE (26-31) describes the lost edit
  - packages/quereus/src/core/database.ts   # `_acquireExecMutex`, `_withMutex`, `exec`, `ingestExternalRowWrite` (3451), `refreshAllMaterializedViews`, `close`
  - packages/quereus/src/core/database-external-changes.ts   # `ingestExternalRowWriteBatch` (142)
  - packages/quereus/src/core/database-internal.ts   # `IngestExternalChangesOptions` (36)
  - packages/quereus/src/core/database-transaction.ts   # where a transaction ends (~415)
  - packages/quereus-store/src/common/store-table.ts   # `applyExternalRowChanges` writes committed storage
  - docs/sync-transactions.md, docs/mv-ingestion.md, docs/usage.md
repro: shown by a run on v6.3.0 (sync: the v6.4.0 source). The cause was read in the source at v6.4.0.
severity: corruption
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

`tasks (id, a, b)` has the row `(1, 0, 0)` on devices A and B.

1. A runs `begin; update tasks set a = 1 where id = 1`.
2. B's edit `b = 9` arrives at A.
3. A commits. A's row is `(1, 1, 0)`, but A's record for `b` says 9. B has `b = 9`. Nothing sends the edit again.

If A rolls back in step 3, the plain store keeps the uncommitted `a = 1`: the incoming cell was merged onto the row as the transaction saw it, and that row was written to committed storage.

# Why

The execution mutex is held for a statement and not for a transaction. The sync adapter takes it between two statements of an open transaction and writes committed storage. The transaction then commits the whole rows it built before. The NOTE in `local-write-tracker.ts` describes this and leaves it open.

# Expected

`(1, 1, 9)` on both devices after the commit. `(1, 0, 9)` on A after a rollback.

# Direction

**The sync adapter waits for the open transaction to end.** Waiting and not refusing, because a sync client does not send a refused batch again until it reconnects.

- `TransactionManager.whenTransactionEnds()` resolves on commit or rollback, or when the database closes.
- `Database.runOutsideTransaction(work)` (public) runs `work` with the mutex held and no transaction open. It takes the mutex, looks, and if a transaction is open registers for its end, releases the mutex and tries again. It rejects when the database closes meanwhile.
- `ingestExternalRowWrite`, `exec` and `refreshAllMaterializedViews` get an option `outsideTransaction`, off by default. With it, the refresh lists the views after the wait, because the transaction can have created or dropped one.
- The adapter uses these for row writes, snapshot writes, replicated DDL and the last view refresh.

**It has to be an option of `ingestExternalRowWrite` and not its new behavior.** A host can use that call with no changes to report, only to hold the execution lock for a moment. If it started to wait for transactions, such a host would stand still for as long as one is open, and for ever if the owner of the transaction waits for it.

A local commit that lands while the batch waits needs nothing new: `LocalWriteTracker` already marks the cells it changed.

**Say that it waits.** Code that has a transaction open and awaits `applyChanges` before ending it waits for itself. Today that works and loses data. The adapter logs a warning, once for each wait, after 10 seconds: a sync batch is waiting for an open transaction. The documents say the same.

# Edge cases

- A transaction that stays open holds back every incoming change until it ends.
- A `begin` that is already queued for the mutex goes first. Callers that always keep one queued would keep the batch waiting. Note it at the function.
- `close` during the wait rejects the waiting call.
- **Replicated DDL.** The decision whether an object already exists, and the DDL itself, are two holds of the mutex. A transaction that begins between them and changes the same table has its own DDL taken for the remote one and not recorded. Rare; note it there.
- `ingestExternalRowChanges` still joins the caller's transaction, as documented.

# Not part of this ticket

- With the isolation layer over another module, or two connections on one store, a commit still writes whole rows. That is `bug-a-commit-writes-back-columns-its-transaction-did-not-change`. The two are independent; the plain store needs this one, and a module that applies incoming changes by itself needs that one.
- A snapshot lists the local rows to delete with a read that sees uncommitted rows of an open transaction (`snapshot-coverage.ts`). If that transaction had deleted a row and rolls back, the row can outlive the snapshot. Needs its own ticket.

# Formats

Nothing stored or sent changes, and no query result does. `BUILTIN_SEMANTICS_EDITION` does not rise. Devices that already differ stay different until the row is edited again.

# Tests

- `packages/quereus-sync/test/sync/concurrent-apply.spec.ts`: the example with commit and with rollback, on the plain store and on the isolated one; it checks the row and the records. Both fail today. Replicated DDL waits.
- `packages/quereus-sync/test/sync/snapshot-bootstrap.spec.ts`: a snapshot write waits.
- `packages/quereus/test/outside-transaction.spec.ts` (new): waits for commit and for rollback; each option; a view created during the wait; close during the wait; **`ingestExternalRowWrite` without the option does not wait.**

# Related

`feat-database-transaction-callback-scope` (backlog) lets a caller run a block as one transaction. `runOutsideTransaction` is not that: its work runs without a transaction and must not call the engine.

# Not verified

- That no caller in this repository awaits `applyChanges` inside a transaction. A search found none.
- That the browser client never keeps a transaction open while the user is idle. If it does, incoming changes stop until it ends.

# Reproduction

In `packages/quereus-sync/test/sync`, with the helpers of `_peer-harness.ts`.

```js
import { makePeer, localWrite, relay, settle, collect } from './_peer-harness.js';

async function run(end) {
	const ordersDdl = 'create table orders (id integer primary key, a integer, b integer) using store';
	const A = await makePeer('A', { createOrders: true, ordersDdl });
	const B = await makePeer('B', { createOrders: true, ordersDdl });
	await localWrite(A, 'insert into orders values (1, 0, 0)');
	await relay(A, B);
	await localWrite(B, 'update orders set b = 9 where id = 1');

	await A.db.exec('begin');
	await A.db.exec('update orders set a = 1 where id = 1');
	await relay(B, A);  // B's edit arrives while A's transaction is open
	await A.db.exec(end);
	await settle();
	return collect(A.db, 'select a, b from orders');
}

await run('commit');
// today: a = 1, b = 0 on A, although A's sync record for b says 9; B keeps b = 9
// expected: a = 1, b = 9 on both
await run('rollback');
// today: a = 1, b = 9: the value that was rolled back is stored
// expected: a = 0, b = 9
// both are right when `relay(B, A)` comes before `begin`
```
