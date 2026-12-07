description: A query with a lateral table function after a left join plans, but fails every time it runs with "rightCallback(...) is not a function or its return value is not async iterable".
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
