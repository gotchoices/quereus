description: Changing the schema inside a transaction and then rolling back leaves materialized views holding rows the rollback removed, permanently, and ordinary queries on the source table can then return those rows' totals.
architecture: docs/invariants.md#mv-001--a-materialized-view-is-a-faster-plain-view
files:
  - packages/quereus-store/src/common/store-module-base.ts      # ddlCommitPendingOps
  - packages/quereus-store/src/common/backing-host.ts           # replaceContents commits the coordinator too
  - packages/quereus-store/src/common/transaction.ts            # commit clears the savepoint stack
  - packages/quereus-isolation/src/isolation-module.ts          # alterTable, dropIndex, renameTable, create: forward DDL while the overlay still holds the rows
  - packages/quereus/src/core/database.ts                       # _commitConnectionEarly
  - docs/store.md
  - docs/design-isolation-layer.md
difficulty: hard
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: Schema changes that commit part of a transaction are a documented contract, `pragma ddl_transaction_policy = 'strict'` already refuses them, and refusing more by default could break applications that rely on the permissive setting.
----
# A schema change commits the view's rows but not the source rows they came from

Behind `IsolationModule`, the usual way to run the store, a transaction's rows wait in a per-connection overlay until commit. The rows that view maintenance derives from them do not: they are queued in the store's own `TransactionCoordinator`. Most schema changes on a store table first commit that coordinator (`StoreModule.ddlCommitPendingOps`; `StoreBackingHost.replaceContents` does the same). So the derived rows become durable while the source rows can still be rolled back.

Still present on 0ce7277da (2026-12-28). Wanted for the release being prepared.

## Reproductions (2026-12-24, commits 0bf6ea84c and d6b5a3aa7, and tag v6.4.0)

Wrapped store, on LevelDB and on in-memory providers. `src(id, g, v)` holds ids 1 and 2. `mv` groups `src` by `g` with a sum and a count. `other` is an unrelated store table.

```sql
begin;
insert into src values (3, 1, 1000);
alter table other add column x integer null;
rollback;
```

`src` holds 1 and 2, and `mv` counts 3 rows. The view is not marked stale. The same aggregate written directly against `src` also counts 3, because the optimizer answers it from the view. Closing cleanly and reopening keeps the wrong rows; only `refresh materialized view` repairs them.

Other forms of the same fault:

- **Other statements.** `drop index`, a table rename, `alter column` (`set collate`, `set data type`, `set not null` with a backfill), `alter primary key`, dropping a UNIQUE, and `create materialized view … using store` all trigger it. `create index` and `create table` do not. Not every one of these was run again on the later commit. `apply schema` inside an explicit transaction triggers it when its plan adds a column. Autocommit statements are safe.
- **`create materialized view` over the transaction's own rows.** `begin; insert into src …; create materialized view mv using store as select … from src; rollback` leaves a live view containing the rolled-back row.
- **Partial rollback.** `rollback to` a savepoint opened before the schema change, then `commit`, leaves the undone rows in the view.
- **Later writes.** Committing the coordinator clears its savepoint stack. If a savepoint was open at the schema change, a write made after it no longer rolls back: wrapped, `mv` keeps rows `src` lost; on a bare `StoreModule`, source and view can both keep them, or the source keeps rows the view lacks. A multi-row insert that fails partway then keeps its first rows.
- **The record of stale views.** A refresh in the transaction followed by a schema change removes the view's name from the record, although the source rows it read are then rolled back.

- **Loading the stored catalog inside the transaction.** `rehydrateCatalog` names each view it recomputes until the next coordinator commit, but the recompute itself makes such a commit (`replaceContents`) when view maintenance has already put rows in the coordinator. Found 2026-12-24 while reviewing `bug-source-written-while-its-view-is-not-loaded`, wrapped, on an in-memory atomic provider that saves a copy after every write: `up` and `s.mv` both read `src`; load everything, `removeSchema('s')`, `begin; insert into src …`, `addSchema('s')`, `rehydrateCatalog` again. While `s.mv` is being recomputed, the copies hold three rows of `up` and two of `src`, and the durable list names only `s.mv`. Reopening one of those copies serves the extra row from `up`. A rollback without a crash is handled: the engine marks both views stale.

A crash after the schema change and before the transaction ends has the same result.

## What the documentation says

`docs/store.md` ("DDL that implicitly commits") and `docs/design-isolation-layer.md` accept that work done before a schema change survives a rollback. Neither mentions views, and neither covers a write made after the schema change. The statement in `docs/store.md` that behind the wrapper the store holds nothing else is wrong, because it holds the view rows. `docs/invariants.md` MV-001 promises that a view equals its body after a rollback.

## Expected

After any schema change inside a transaction, and any later rollback, a view equals its body over the rows that remain, or is marked so that reads do not trust it. A write made after a schema change rolls back to a savepoint opened before it.

One change at the wrapper covers most of this: before forwarding a schema change that will commit the store, flush the overlays into the coordinator, so that source rows and view rows become durable together. That makes the wrapped store behave as the bare one already documents. The alternatives are to refuse such a schema change while the transaction has uncommitted rows, or to buffer schema changes with the transaction, which is `feat-transactional-ddl-native-backends` and much larger. Whichever is chosen, the coordinator also has to keep its savepoint depth across the early commit.
