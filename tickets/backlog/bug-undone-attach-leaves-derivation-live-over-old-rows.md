description: When turning a table into a maintained one is undone (rolled back, or failed after the switch), the table stays marked as maintained and up to date while holding its old rows, so it silently disagrees with its own definition from then on.
architecture: docs/materialized-views.md
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`attachMaintainedDerivation`: everything after its try/catch — `linkAndPropagateAttach`, which calls `_propagateBulkWriteChanges`, then the savepoint release and the lifecycle event)
  - packages/quereus/src/runtime/emit/materialized-view.ts (`refreshMaintainedTable` / `markStaleIfPresent`: the remedy refresh already uses)
  - packages/quereus/src/core/database.ts (`_onTransactionUndo`)
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: The table already went through the same escape-the-rollback path every DDL statement takes under the permissive policy, and a manual `refresh materialized view` repairs it, so a maintainer may prefer to document it rather than add another undo hook.
----
# An undone attach leaves the derivation live over the pre-attach rows

`alter table m set maintained as <body>` (and the fill behind `create table … maintained as`) switches the catalog record to a maintained table, registers row-time maintenance, and reconciles `m`'s rows to the body's in the transaction's pending state. Under the default (`permissive`) DDL transaction policy the catalog switch survives a rollback — that much is documented (`test/logic/10.1.4-ddl-transaction-policy.sqllogic`). But the rows do roll back, so afterwards `m` is a live, non-stale maintained table whose rows are not what its body derives. Row-time maintenance then applies later source writes incrementally on top of the wrong base, so the gap never closes on its own, and the query rewrite treats `m` as a faithful copy.

`refresh materialized view` has the same shape of problem and already handles it: `refreshMaintainedTable` registers `db._onTransactionUndo(() => markStaleIfPresent(...))`, which marks the table stale again whenever the work it describes is undone (rollback, failed commit, or a `rollback to savepoint` covering it). The attach has no such hook.

## Reproductions (memory backend, verified 2026-12-02)

All three end with `m` maintained, `derivation.stale === false`, holding `(1, 1)` only, although the body derives `(1, 1), (2, 100)`; a later `insert into src values (3, 3)` then gives `m = (1,1), (3,3)`.

```sql
create table src (id integer primary key, v integer);
insert into src values (1, 1), (2, 100);
create table m (id integer primary key, v integer);
insert into m values (1, 1);
```

1. Explicit rollback: `begin; alter table m set maintained as select id, v from src; rollback;`
2. A consumer fails inside the attach statement (the attach's savepoint takes back the rows, inside an explicit transaction too, but the catalog stays switched) — `create table m2 (id integer primary key, v integer, check (v < 50)) maintained as select id, v from m;` before the attach; the attach then fails with the CHECK message from `main.m2` while cascading its diff (the cascade runs after the attach's try/catch, so its catch does not restore the prior record).
3. A commit-time assertion rejects the attach — `create assertion m_small check (not exists (select 1 from m where v > 50));` before the attach; the attach fails with `Integrity assertion failed: m_small`. Reachable since `maintained-table-attach-skips-parent-side-enforcement` made the attach record its diff in the change log; before that the assertion was never dispatched and the attach wrongly succeeded.

## Expected

When the attach's work is undone, `m` is not left claiming rows it does not hold. The refresh's answer fits: mark the derivation stale on undo, so reads re-validate and the next `refresh materialized view m` re-derives the rows. Restoring the prior record (plain table, or the prior derivation) is the alternative; it is harder because a reshaping attach has already changed the module's columns non-transactionally.
