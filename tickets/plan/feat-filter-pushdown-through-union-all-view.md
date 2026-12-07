description: A filter on a view whose body is a union all of several selects is not passed into the arms, so looking up one key through the view reads every row of every arm.
architecture: docs/optimizer.md#predicate-analysis-and-pushdown
files: packages/quereus/src/planner/rules/predicate/, packages/quereus/src/planner/nodes/set-operation-node.ts
----

# Push a filter on a view's column down through `union all`

Reported from SiteCAD (its ticket `quereus-a-filter-on-a-view-over-a-union-reads-every-row`, blocked on this or on either of `bug-lateral-tvf-after-outer-join-fails` / `bug-correlated-subquery-in-lateral-tvf-argument-loses-row-context`).

## Shape

```sql
create view EffectiveParameter as
select d.entity_id as entity_id, json_extract(decl.value, '$.name') as name, …
from (select s.entity_id as entity_id, s.parameters as parameters from Solid s
      union all select i.entity_id, s.parameters from Instance i join Solid s on s.entity_id = i.prototype_id
      union all select i.entity_id, c.parameters from Instance i join Component c on c.entity_id = i.prototype_id) d
cross join lateral json_each(d.parameters) decl
```

`Solid`, `Instance`, `Component` are keyed by `entity_id`. Measured on 5.10.0, memory store, 3,000 instances (18,006 view rows): `select value from EffectiveParameter where entity_id = ? and name = 'flow'` costs about what `select count(*) from EffectiveParameter` does (≈ 590 ms vs 815 ms). The plan was not read; the conclusion is from timings.

## Wanted

`entity_id = ?` on the view reaches each `union all` arm, mapped to that arm's column (`s.entity_id`, `i.entity_id`, `i.entity_id`), and each arm seeks its keyed table. The filter must pass through the lateral `json_each` too, since it reads only `d`'s column. A union (distinct) arm can take the same push.

## Tests

A plan test that each arm seeks; a sqllogic case that the filtered view returns the same rows as the unfiltered view filtered afterwards, including an arm whose column is an expression (no push into that arm, filter kept above it).
