description: A lateral table function whose argument holds a subquery correlated to the outer row plans, but fails when run with "No row context found for column id".
architecture: docs/optimizer.md#retrieve-push-down-and-correlated-access
files: packages/quereus/src/runtime/context-helpers.ts (`resolveAttribute`), packages/quereus/src/runtime/emit/filter.ts
repro: reported
----

# A correlated subquery in a lateral table function's argument loses its row context

Reported from SiteCAD (its ticket `quereus-a-filter-on-a-view-over-a-union-reads-every-row`, arm 3; any one of that ticket's three Quereus tickets unblocks it). Found on 5.10.0.

## Repro

```sql
create table Entity (id integer primary key);
create table Instance (entity_id integer primary key, prototype_id integer);
create table Solid (entity_id integer primary key, parameters text);
create view V as
select e.id, decl.value
from Entity e
cross join lateral json_each(coalesce(
  (select s.parameters from Solid s where s.entity_id = e.id),
  (select s.parameters from Instance i join Solid s on s.entity_id = i.prototype_id where i.entity_id = e.id),
  '[]')) decl;
select * from V;
```

The view is created; a read fails with `No row context found for column id. The column reference must be evaluated within the context of its source relation.`, thrown from `resolveAttribute` under the filter emitter. Narrow it: one subquery or two, with and without the join inside the second.

## Expected

One row per element of the entity's parameter array. Add a sqllogic case.
