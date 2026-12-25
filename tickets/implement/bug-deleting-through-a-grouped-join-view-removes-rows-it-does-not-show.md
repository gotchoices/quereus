---
description: A view joins two tables and groups the result, for example to list the orders with more than one line. `delete from` that view is accepted and removes rows of orders the view does not show. The same view over one table refuses the delete.
architecture: docs/vu-operators.md
files:
  - packages/quereus/src/planner/mutation/multi-source.ts   # `analyzeJoinView` (1135); the body is planned at 1181
  - packages/quereus/src/planner/mutation/cte-flatten.ts   # `assertInlinableInner` (159; the grouping test at 176)
  - packages/quereus/test/logic/93.2-view-mutation-pending.sqllogic, packages/quereus/test/logic/93.4-view-mutation.sqllogic
  - docs/vu-operators.md
repro: shown by a run on v6.3.0 (sync: the v6.4.0 source). The cause was read in the source at v6.4.0.
severity: corruption
likelihood: unusual
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

```sql
create view big as
  select o.id as id, count(l.id) as n
  from orders o join lines l on l.order_id = o.id
  group by o.id having count(l.id) > 1;
delete from big;
```

Order 1 has one line and order 2 has two, so `big` shows order 2. The delete is accepted and removes all three lines. `delete from big where id = 1` removes the line of order 1, though the view has no such row. Without a foreign key between the tables, the matching rows of both are deleted.

- The same query as a subquery (`delete from (select …) as v`) or as a `with` member does the same. So does a join view with an aggregate and no `group by`.
- `with a as (select count(*) as n from t), v as (select 1 as x from a) delete from v`: `v` has one row, and every row of `t` is deleted.

# Why

`analyzeJoinView` refuses bodies with `limit`, `distinct` and `select *`, and never looks for grouping. The one check for aggregates, `classifyViewBody`, runs for bodies over a single table. The delete finds its rows in the join below the aggregate, with the user's `where` and the view's `where`. Grouping and `having` are ignored.

For the chain of `with` members, `assertInlinableInner` refuses `group by` and `having` but not an aggregate alone. The aggregate is lost when the member is merged into the next one.

# Expected

A write through a view whose rows are groups is refused, over one table and over a join.

# Direction

- `multi-source.ts`: a new `rejectGroupedBody` walks the planned body from the root to the join and raises `unsupported-aggregate` when it meets an `AggregateNode`. `analyzeJoinView` calls it as soon as the body is planned. Every write over a join goes through there: view, subquery, `with` member, and the join legs of a set operation. It looks at the plan and not at the text, because every way of grouping becomes that one node.
- `cte-flatten.ts`: `assertInlinableInner` also refuses a body whose select list has an aggregate, with the existing `collectAggregateFunctionExprs`.

# Edge cases

- **Window functions stay allowed for a delete over a join, unless the body also groups.** A window keeps every joined row, so the delete removes the right rows today.
- `update` and `insert` were refused already. They now give the reason with the aggregate.
- A set operation with a grouped join leg refuses a write that reaches that leg. Writes that go only to its other legs still work.
- `view_info` says NO for a grouped join view. For a set operation with a grouped leg of plain columns it still says YES, though the write is refused. That is already so for legs over one table and does not change here.

# Formats

Nothing stored changes, and no query result does. `BUILTIN_SEMANTICS_EDITION` does not rise. A delete that was accepted is now refused. Rows it removed do not come back.

# Tests

- `93.2-view-mutation-pending.sqllogic`: a grouped join view refuses delete, update and insert. Also the forms as subquery and as `with` member; `group by` alone, `having` alone; an aggregate alone and inside an expression; a left join; a leg of a set operation; a window over grouped rows; tables without a foreign key. The row counts are checked after each. The first fails today.
- Two deletes that must keep working: one that goes only to the ungrouped leg of a set operation, and one through a windowed join without grouping, which removes just the named row.
- `93.4-view-mutation.sqllogic`: the chain with a lone `count(*)` is refused and the table keeps its rows.
- `docs/vu-operators.md`, sections Window Functions and Aggregation.
