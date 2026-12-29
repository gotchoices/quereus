description: Rows written to a stored table or view and then dropped in the same transaction can turn up in the next table created with that name, even if the transaction was rolled back.
prereq:
architecture: docs/store.md#ddl-that-implicitly-commits
files:
  - packages/quereus-store/src/common/store-module.ts        # destroy
  - packages/quereus-store/src/common/store-module-base.ts   # endUnownedTransaction
  - packages/quereus-store/src/common/transaction.ts         # TransactionCoordinator: the queue of writes
difficulty: medium
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: It takes a drop in the same transaction as writes to the dropped table, and then a new table of the same name, so a maintainer may put it behind faults that ordinary use reaches.
----
# Rows written before a drop appear in the next table of that name

The store queues a transaction's writes in one shared object, the `TransactionCoordinator`, and writes them to storage at commit. `StoreModule.destroy` deletes a dropped table's storage but leaves the table's own queued writes in that queue. They are still written by the next commit, into storage of the dropped name.

If the dropped table was the only one the transaction had written through the store, the drop also removes the last connection that would have ended the coordinator's transaction. Then `commit` and `rollback` do not reach it. It stays open with the writes queued, and the next unrelated write commits them.

On a bare `StoreModule` over LevelDB:

```sql
create table t (id integer primary key) using store;
create table u (id integer primary key) using store;
begin;
insert into t values (1);
drop table t;
rollback;
insert into u values (9);
create table t (id integer primary key) using store;
select id from t;   -- returns 1, expected nothing
```

The same happens with `commit` in place of `rollback`.

Behind the isolation wrapper (`createIsolatedStoreModule`) the rows of an ordinary table are staged elsewhere and the case above is correct. The rows of a materialized view are not staged, so this one is wrong there too, again with either ending:

```sql
create table src (id integer primary key) using store;
create materialized view mv using store as select id from src;
begin;
insert into src values (1);
drop materialized view mv;
rollback;
insert into u values (9);
create table mv (id integer primary key) using store;
select id from mv;  -- returns 1, expected nothing
```

With the package's in-memory provider the rows do not appear, because it closes a deleted store for good, but the coordinator stays open there too.

## Expected

After `drop table` or `drop materialized view`, nothing written to the dropped table earlier in the transaction reaches storage, whichever way the transaction ends. Writes queued for other tables are unaffected and still commit or roll back with the transaction. When the transaction has ended, the coordinator's transaction has ended as well.

## Notes

- The coordinator is shared by every table of the module, and by every database that uses the module. Rolling the whole queue back on a drop would lose the writes of the others.
- `endUnownedTransaction`, which `destroy` calls, ends a coordinator transaction that nobody is left to end, but only if nothing is queued. Once the dropped table's writes are gone from the queue, it covers the second half of this fault.
- Savepoints mark positions in the queue, so taking writes out of the middle of it has to keep them right.
- Seen on 2026-12-29 while implementing `bug-ddl-inside-a-transaction-leaves-views-ahead-of-their-source`, which does not change this path.
