---
description: A view can contain a named query that has the same name as the table it reads. If that query stands under `with recursive`, renaming the table or one of its columns does not update the view, and the view fails from then on.
architecture: docs/sql-alter-rename.md
files:
  - packages/quereus/src/schema/rename/table-rename.ts   # `pushWithFrame` (~700): every member of a `with recursive` clause is registered before its own body is visited
  - packages/quereus/src/schema/rename/column-rename.ts   # `pushWithFrame` (~1431): the same
  - packages/quereus/src/planner/analysis/recursive-cte-shape.ts   # `isRecursiveCte`: which members recurse, and what their first query reads
repro: verified
severity: edge-case
likelihood: unusual
difficulty: medium
tradeoffs: The view fails with a clear "not found" message and can be created again, and few views give a named query the name of the table it reads and also say `recursive`.
---

# Reproduction

Run on 2026-12-29:

```sql
create table tasks (id integer primary key);
create view v as with recursive tasks as (select id from tasks) select id from tasks;
alter table tasks rename to jobs;
select id from v;
-- today: Table 'tasks' not found in schema path: main
-- expected: the rows of jobs, as for the same view without `recursive`
```

A column rename has the same fault: with `with recursive tasks(k) as (select id from tasks)`, `alter table tasks rename column id to jid` leaves `id` in the body, and the view fails with `Column not found: id`.

# Why

Both rename walkers register the name of each member of a `with recursive` clause before they visit its body, so every read of that name counts as a read of the member. The planner binds it otherwise (docs/sql-select-cte.md § 3.7.2): in a member that does not recurse, and in the first query of one that does, the name is the outer table.

# Expected

The walkers bind each name as the planner does, so these reads are rewritten.

It is not enough to ask `isRecursiveCte`. A rename **to** the member's own name can turn a table read in a later query of a compound body into a self-reference: with `with recursive jobs as (select 1 as id union all select id from tasks)`, renaming `tasks` to `jobs` must write the read with its schema (`main.jobs`). The table walker already adds a schema when a `with` name would capture the new name (`cteShadows`). That check has to cover the member itself.
