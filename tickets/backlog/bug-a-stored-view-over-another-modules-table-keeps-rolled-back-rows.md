description: A materialized view kept in persistent storage whose source table lives somewhere else, such as in memory, keeps rows that were rolled back if the transaction also changed the schema of a stored table.
prereq:
architecture: docs/invariants.md#mv-001--a-materialized-view-is-a-faster-plain-view
files:
  - packages/quereus-store/src/common/store-module-base.ts   # ddlCommitPendingOps
  - packages/quereus-store/src/common/backing-host.ts        # replaceContents
  - packages/quereus/src/core/database-materialized-views.ts # what the engine knows about stale views
  - docs/mv-backing-host.md                                  # § Cross-module atomicity, § The record of stale views
difficulty: hard
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: It takes a view and its source in different modules and a schema change in the same transaction, a refresh or a reopen repairs the view, and `pragma ddl_transaction_policy = 'strict'` already refuses the schema change.
----
# A stored view over another module's table keeps rolled-back rows

Most schema changes on a store table commit the store's pending writes in the middle of the transaction, because they rewrite storage directly. Those writes can include a materialized view's rows. If the view's source table belongs to another module, the source's rows are not part of that commit, and a rollback removes them while the view's rows stay.

```sql
create table src (id integer primary key) using memory;
create table other (id integer primary key) using store;
create materialized view mv using store as select id from src;
begin;
insert into src values (1);
alter table other add column x integer null;
rollback;
select id from src;  -- nothing
select id from mv;   -- 1, expected nothing
```

Verified on 2026-12-29 with `src` in the memory module and in a second store module, and with the store both bare and behind the isolation wrapper. By reading, `create materialized view ... using store` inside the transaction has the same effect on other stored views, since it commits the same pending writes.

`bug-ddl-inside-a-transaction-leaves-views-ahead-of-their-source` fixed this for a view and a source in the same module, by having the isolation wrapper hand over its staged rows before the commit (`VirtualTableModule.beforeEarlyCommit`). That cannot reach rows another module holds.

## Expected

After the rollback, a read of the view returns what its body returns over the source, as MV-001 states. Marking the view stale is enough if a read of it then goes through the body or reports the staleness, as a stale view does today.

## Notes

- `feat-transactional-ddl-native-backends` would remove the early commit altogether, and this fault with it, but is much larger.
- Reopening the database repairs such a view: rehydrate refills every view that has a source in another module.
