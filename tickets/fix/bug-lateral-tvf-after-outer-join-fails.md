description: A query with a lateral table function after a left join plans, but fails every time it runs with "rightCallback(...) is not a function or its return value is not async iterable".
prereq: bug-correlated-subquery-in-lateral-tvf-argument-loses-row-context
architecture: docs/optimizer-joins.md
files: packages/quereus/src/runtime/emit/join.ts
repro: reported
----

# A lateral table function after an outer join fails when run

Reported from SiteCAD (its ticket `quereus-a-filter-on-a-view-over-a-union-reads-every-row`, arm 2; any one of that ticket's three Quereus tickets unblocks it). Found on 5.10.0.

## Repro

```sql
create table Entity (id integer primary key);
create table Instance (entity_id integer primary key, prototype_id integer);
create table Solid (entity_id integer primary key, parameters text);
create view V as
select e.id, decl.value
from Entity e left join Instance i on i.entity_id = e.id
cross join lateral json_each(coalesce((select s.parameters from Solid s where s.entity_id = e.id), '[]')) decl;
select * from V;
```

The view is created; every read fails with `Execution error: rightCallback(...) is not a function or its return value is not async iterable`. Check whether it needs the view or the scalar subquery in the argument, or reproduces with a plain `json_each(e.something)` after the left join.

## Expected

The rows of the same query with the left join replaced by its inner-join-plus-unmatched equivalent. Add a sqllogic case.

## Likely shared cause (noted 2026-12-07)

While working `bug-correlated-subquery-in-lateral-tvf-argument-loses-row-context`, this ticket's repro produced the same error, and a prototype of that ticket's fix (a relational sub-program returning a Promise instead of rows when its table-function argument holds a subquery, plus `TableFunctionCallNode.withChildren` re-minting attribute ids) made it return `[{"id":1,"value":10},{"id":1,"value":11}]` with the data `Entity (1),(2),(3)`, `Solid (1,'[10,11]'),(5,'[50]')`, `Instance (2,5)`. Once that ticket lands, re-run this repro; if it passes, the remaining work is a sqllogic case (that ticket may already include this shape).
