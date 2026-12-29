description: When a schema change inside a transaction saves the transaction's rows early, those rows are not checked against rules that are judged at commit, and other devices and listeners are not told about them if the transaction is then rolled back.
prereq:
architecture: docs/store.md#ddl-that-implicitly-commits
files:
  - packages/quereus/src/core/database-transaction.ts        # commitTransaction: what a commit owes; commitConnectionEarly; rollbackTransaction
  - packages/quereus/src/core/database-events.ts             # batched events, savepoint layers, discardBatch
  - packages/quereus-store/src/common/store-module-base.ts   # ddlCommitPendingOps
  - packages/quereus-store/src/common/backing-host.ts        # replaceContents
  - packages/quereus-store/src/common/store-connection.ts    # commitEarly
  - packages/quereus-sync/src/sync/sync-manager-impl.ts      # records local changes from onTransactionCommit
difficulty: hard
repro: verified
severity: corruption
likelihood: unusual
tradeoffs: It takes a schema change in the same transaction as row writes, which `pragma ddl_transaction_policy = 'strict'` already refuses, and transactional schema changes in the store would remove the early commit altogether.
----
# Rows saved early by a schema change skip the work of a commit

Most schema changes on a store table commit the store's pending rows in the middle of the transaction. The engine does not know that this happened. A normal commit checks assertions and deferred constraints first, and afterwards delivers the change events and runs the watchers. The early commit does none of it, and the engine still treats the rows as undecided: a rollback discards their events, and a `rollback to` an earlier savepoint also discards the record that they need checking.

All cases below were run on 2026-12-29 on a bare `StoreModule` and behind the isolation wrapper, with the same result on both. The setup:

```sql
create table src (id integer primary key, w integer) using store;
create table other (id integer primary key) using store;
create materialized view mv using store as select id from src;
create assertion small check (not exists (select 1 from src where w > 5));
```

**A rule is broken for good.** The `commit` reports the violation, but the row is already saved.

```sql
begin;
insert into src values (1, 100);
alter table other add column x integer null;
commit;                  -- error: Integrity assertion failed: small
select id, w from src;   -- 1, 100
```

With `savepoint a` after `begin` and `rollback to a` before `commit`, the commit succeeds and nothing reports the violation. A foreign key to a missing parent row, with `pragma foreign_keys = on`, behaves like the first case.

**A saved row is never announced.** Without the assertion:

```sql
begin;
insert into src values (1, 1);
alter table other add column x integer null;
rollback;
select id, w from src;   -- 1, 1
```

Neither `Database.onDataChange` nor `Database.onTransactionCommit` reports the row. `rollback to` an earlier savepoint followed by `commit` loses it the same way. The sync layer records local changes from `onTransactionCommit`, so by reading, such a row is never sent to other devices. The store's own event emitter does report it.

On a bare store the materialized view is not needed. Behind the wrapper it is, because without pending view rows the store commits nothing early.

## Expected

An early commit owes the rows it saves what an ordinary commit owes them:

- If a rule judged at commit is violated at that point, the schema change fails and nothing is saved.
- Once rows are saved, their change events are delivered whichever way the transaction ends, and once only.

## Notes

- The store commits early in three places: `ddlCommitPendingOps`, `StoreBackingHost.replaceContents` and `StoreConnection.commitEarly`. The last is reached through the engine (`commitConnectionEarly`), the first two are not, so the engine has no single place today where it learns of an early commit. One such place would cover every case above.
- `feat-transactional-ddl-native-backends` would remove the early commit, and this fault with it, but is much larger.
- `docs/store.md` § DDL that implicitly commits describes the present behaviour and has to change with it.
