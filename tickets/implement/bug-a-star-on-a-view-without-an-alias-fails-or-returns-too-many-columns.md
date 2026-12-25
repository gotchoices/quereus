---
description: `select v.* from v` fails when `v` is a view that has no alias in the query. In a join, `t.*` can also return the columns of a view that reads `t` inside, without an error.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/sql-select.md
files:
  - packages/quereus/src/planner/building/select.ts   # `buildFrom`, the view branch (640-647)
  - packages/quereus/src/planner/nodes/project-node.ts   # `relationName: 'projection'` (167); `withChildren` (375) is the model for the new method
  - packages/quereus/src/planner/nodes/alias-node.ts   # `buildType` (39-48)
  - packages/quereus/src/planner/nodes/table-function-call.ts   # attributes without a relation name (56-61)
  - packages/quereus/src/planner/nodes/internal-recursive-cte-ref-node.ts   # the same (35-40)
  - packages/quereus/src/planner/building/select-projections.ts   # `buildStarProjections` (59-78), read, not changed
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (32)
  - packages/quereus/test/optimizer/plan-shape-decisions.spec.ts   # line 88 expects no `ALIAS` node
  - docs/sql-select.md   # "Source names" (501)
  - docs/optimizer-rules.md   # `ruleProjectionPruning` (32)
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: common
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table tasks (id integer primary key, title text);
create view open_tasks as select id, title || '!' as label from tasks;
create view all_tasks as select * from tasks;

select open_tasks.* from open_tasks;   -- Table 'open_tasks' not found in FROM clause for qualified SELECT *
select tasks.* from all_tasks join tasks on tasks.id = all_tasks.id;   -- four columns; expected two
select tasks.* from all_tasks;   -- returns rows; expected the error above
```

`select x.* from open_tasks x` and `select open_tasks.id from open_tasks` work. A table of a logical schema behaves like a view here. So do a table function without an alias (`select generate_series.* from generate_series(1, 2)`) and the reference to a recursive query in its own recursive step.

# Why

A qualified star takes the columns whose `Attribute.relationName` is the qualifier. The view branch of `buildFrom` sets that name only when the query gives an alias. Without one, the columns keep the name they have inside the view: `projection`, `aggregate`, or the name of the table when the body passes its rows through. A body counts as passing through when it lists exactly the table's columns in their order, not only when it says `select *`.

`TableFunctionCallNode` and `InternalRecursiveCTERefNode` set no name.

# Expected

`docs/sql-select.md` already says it: each source exposes its alias, else its own name, for `t.x` and for `t.*`. The tables that a view reads are not visible by name outside the view.

# Direction

One function in `select.ts`, called from the view branch, gives the view's columns the alias or else the view's name:

- with an alias: an `AliasNode`, as today;
- no alias, and the body ends in a `ProjectNode`: that node is built again with the new name (`ProjectNode.withRelationName`; ids, names, types and `authoredInverse` stay);
- no alias, and every column already carries the view's name, as in a logical table over one basis table of the same name: nothing is added. Its plan stays exactly as it is;
- no alias, any other body: an `AliasNode` with the view's name.

**Why not always an `AliasNode`.** `ruleProjectionPruning` drops the unused columns of a view only when its projection lies directly under the outer one. An `AliasNode` between them would stop that for every view read without an alias. `property-planner.spec.ts` checks it.

`AliasNode.buildType` must number repeated column names as the other nodes do (`disambiguateColumnNames`). An aggregate over `group by l.a, r.a` numbers them (`a`, `a:1`) in its type and not in its attributes, and `AliasNode` takes the names of the attributes. `registerColumnScope` then throws "Symbol 'a' already exists". That happens today when such a view has an alias.

The table function and the recursive reference set `relationName` to their own name.

# What else changes

- **Statements that named a hidden table fail.** `select tasks.* from all_tasks` gets the usual error. A saved view with such a body fails when it is read. A materialized view with one fails to load at the next open, because its body is planned there; its stored rows are kept. Name both in the release notes, with the correction: `all_tasks.*`.
- **Plans.** A view that passes the rows of a table of another name through and has no alias keeps an `ALIAS` node, as one with an alias does today. Filters, sorting and limits still get past it. Joins are not put in a new order across it. A module that runs whole queries itself (`supports()`) gets no projection or limit through it; that is `bug-table-alias-stops-query-module-growth` (backlog).

# Formats

Nothing stored changes its form. The join above gives another result over the same rows, and a materialized view can have such a body. Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line.

# Edge cases

- The qualifier in another letter case, and the view read as `main.v`.
- A view over a view: only the outer one's name is visible.
- A body that ends in an aggregate, a `union`, `values`, or `order by … limit`.
- A view with its own column names (`create view v (a, b) as …`).
- `order by 1` with a qualified star.
- `with inverse` columns: a write through the view works as before.

# Tests

- `test/logic/08-views.sqllogic`: the three statements above, and a qualified star over each kind of body in the list.
- `test/logic/07.3.2-grouped-select-list-shape.sqllogic`: a view that groups by two columns of the same name, with and without an alias.
- `test/logic/51-lens-foundation.sqllogic`: `select Car.* from appcar.Car`, a logical table over two basis tables. One whose basis table has the same name would pass without the fix.
- `test/logic/03.5-tvf.sqllogic`, `test/logic/13-cte.sqllogic`: the table function and the recursive reference.
- `plan-shape-decisions.spec.ts` 88: replace "no `ALIAS` node" with "no `FILTER` above the `ALIAS`", which is what the test is about.
- A plan test: a logical table over one basis table of the same name, read without an alias, has no `ALIAS` node.
- A plan test: a filter on the primary key of a view that passes through still becomes a seek (line 68 of the same file), and `limit 1` on it still reaches the module.

# Related

`bug-table-alias-stops-query-module-growth` (backlog) reaches views without an alias too, once this lands. No order is needed.

# Not verified

- That no other test expects a plan without an `ALIAS` node for such a view. The search covered `ALIAS` and `relationName` in `test/`.
