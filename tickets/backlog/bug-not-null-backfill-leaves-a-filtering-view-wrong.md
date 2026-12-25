description: Making a column required fills its empty cells with the default value, but a materialized view that only filters on that column keeps its old rows, so queries miss the rows that now match.
architecture: docs/mv-schema-change.md
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts   # valueSemanticsChangedColumns, tryRecompileMaterializedViewLive
  - packages/quereus/src/core/database-materialized-views.ts         # the table_modified listener that keeps a view live or marks it stale
  - docs/mv-schema-change.md                                         # "Structural ALTERs keep provably-unaffected dependents live"
difficulty: medium
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: Marking every reading view stale on `set not null` freezes views that were in fact unaffected until someone refreshes them, so a cheap fix trades a rare wrong answer for a more common inconvenience.
----
# `set not null` changes stored values, but the check that keeps a view live assumes it does not

When a source column changes, a dependent view stays live if its shape is unchanged and it reads no column whose values changed meaning. `valueSemanticsChangedColumns` counts a changed type or collation and leaves out NOT NULL, on the reasoning that nullability does not affect what the body evaluates to. But `alter column … set not null` on a column with a default replaces its stored NULLs with that default, and those rows are not passed to view maintenance.

## Reproduction (2026-12-24, plain memory tables; also at tag v6.4.0)

```sql
create table src (id integer primary key, v integer null default 5);
insert into src values (1, 5), (2, null);
create materialized view mv as select id from src where v = 5;
alter table src alter column v set not null;
```

`src` now holds `(1, 5), (2, 5)`. `select id from mv` returns only 1, and so does `select id from src where v = 5`, which the optimizer answers from the view. Without the view, that query returns 1 and 2. The view is not marked stale. `refresh materialized view mv` repairs it. On store tables, wrapped and bare, the wrong rows also survive a clean reopen.

A view that selects `v` itself is marked stale, because its column's nullability changes. Only a view that uses `v` without returning it, in a filter for example, is silently wrong.

## Expected

After the statement, the view equals its body or is marked stale. A backfill that replaced no NULLs should leave the view live, which needs the statement to report whether it changed any rows; the event the listener receives does not say so today.

The documentation gives the same reasoning as the code and needs correcting with it.
