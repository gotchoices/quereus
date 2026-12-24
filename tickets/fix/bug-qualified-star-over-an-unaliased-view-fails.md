description: Selecting all columns of a view by writing the view's name before the star fails with a "not found in FROM clause" error unless the query also gives the view an alias, although the same query over a table works.
architecture: docs/sql.md
files:
  - packages/quereus/src/planner/building/select.ts               # buildFrom: the plain-view branch and the shared alias tail
  - packages/quereus/src/planner/building/select-projections.ts   # buildStarProjections matches on Attribute.relationName
difficulty: easy
repro: verified
severity: edge-case
likelihood: normal-use
----
# `select v.* from v` fails when `v` is a plain view

Verified 2026-12-24 against the memory backend:

```sql
create table t (id integer primary key, v integer);
create view w as select id, v from t;

select w.* from w;                               -- Table 'w' not found in FROM clause for qualified SELECT *
select w.*, t.id from w join t on t.id = w.id;   -- same error
select x.* from w x;                             -- works
select t.* from t;                               -- works
```

A materialized view works, and so does a CTE.

## Cause

`buildStarProjections` picks the columns whose `Attribute.relationName` equals the qualifier. A table's attributes carry the table's name, and an aliased source is wrapped in an `AliasNode`, which sets the alias. An unaliased plain view is not wrapped, so its attributes keep whatever its body's top node gave them (`projection`, for a `ProjectNode`).

`buildMaintainedTableSource` in the same file met this for a materialized view that is read through its body and wraps the body in an `AliasNode` with the view's own name. The same would do for a plain view.

## Expected

`select w.*` over an unaliased view returns the view's columns, alone and in a join. Reference by a schema-qualified name (`from main.w`) behaves the same. Plan snapshots over unaliased views may gain an `Alias` node.
