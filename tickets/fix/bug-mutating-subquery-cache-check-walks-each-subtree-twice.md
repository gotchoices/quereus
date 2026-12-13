---
description: Planning a key lookup on a view that left-joins a table to an aggregate over another view can take seconds or minutes, because the check for writes on a join's right side walks every subtree below it twice per level — about 2^depth node visits for each join, on every pass. The same read without the key filter plans in milliseconds.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/planner/rules/cache/rule-mutating-subquery-cache.ts   # containsOperationsWithSideEffects (~l.101-125): recurses into getChildren(), then again into getRelations() ("preserved for compatibility")
  - packages/quereus/src/planner/framework/characteristics.ts   # hasSideEffects (~l.36) and the comment at ~l.42: `physical.readonly` propagates as AND-of-children, so hasSideEffects(node) ⇔ subtreeHasSideEffects(node)
repro: verified on 6.1.0 with the plain in-memory script below (and by CPU profile); the function reads the same at 6.2.0 (`abe766586`).
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-key-filter-on-a-join-over-a-deep-view-takes-seconds-to-plan`, found 2026-12-09).

# What happens

A key filter on a view whose body left-joins a table to an aggregate over another view keeps the join as a logical nested loop rather than a hash join. `ruleMutatingSubqueryCache` then calls `containsOperationsWithSideEffects(rightSide)`, which recurses into `node.getChildren()` and then again into `node.getRelations()`. A relational node's relations are among its children, so each relational subtree below the join is walked twice per level. Nothing short-circuits on a read-only plan: the walk stops only at a node with side effects.

`node --cpu-prof` over the script below: of 2,086 samples, 989 were self time in `containsOperationsWithSideEffects`, 317 in `PlanNodeCharacteristics.hasSideEffects` and 124 in `PlanNode.physical`. Inside SiteCAD (the same shape over lamina tables), a view of this shape took 1.9–2.1 s to plan one row, and the view one level above it did not finish planning `where id = 1` in 5 minutes.

# Reproduction (plain Quereus, in-memory)

Planning times at load average 10, on 6.1.0:

| Read planned (`select op from query_plan(…)`) | ms |
|---|---|
| `select * from Flow where zone_id = 1` | 36 |
| `select * from ZoneTotal` | 16 |
| `select * from ZoneTotal where id = 1` | 42 |
| `select * from SysTotal` | 18 |
| `select * from SysTotal where id = 1` | 1,773 |

A filter on a column that is not the join key (`where system_id = 1`) is as fast as the unfiltered read.

```js
import { Database } from '@quereus/quereus';

const db = new Database();
const run = async (sql) => { for await (const _ of db.eval(sql)) { /* drain */ } };
await run(`create table Zone (id integer primary key, system_id integer null)`);
await run(`create table Part (id integer primary key, zone_id integer null)`);
await run(`create table Decl (id integer primary key, params text)`);
await run(`create table Prop (entity_id integer, name text, value text null, primary key (entity_id, name))`);
await run(`create table Inst (entity_id integer primary key, proto integer)`);
await run(`create table Sys (id integer primary key, name text)`);
await run(`create view Param as
  select d.id as entity_id, json_extract(j.value, '$.name') as name, coalesce(p.value, json_extract(j.value, '$.d')) as value
    from Decl d cross join lateral json_each(d.params) j left join Prop p on p.entity_id = d.id and p.name = json_extract(j.value, '$.name')
  union all
  select i.entity_id, json_extract(j.value, '$.name'), coalesce(p.value, json_extract(j.value, '$.d'))
    from Inst i join Decl d on d.id = i.proto cross join lateral json_each(d.params) j left join Prop p on p.entity_id = i.entity_id and p.name = json_extract(j.value, '$.name')`);
await run(`create view Flow as
  select p.id as entity_id, p.zone_id as zone_id, v.f as flow
    from Part p join (select e.entity_id as entity_id, max(case when e.name = 'f' then e.value end) as f from Param e group by e.entity_id) v on v.entity_id = p.id
   where p.zone_id is not null`);
await run(`create view ZoneTotal as
  select z.id as id, z.system_id as system_id, coalesce(o.n, 0) as n, o.flow as flow
    from Zone z left join (select f.zone_id as zone_id, count(*) as n, sum(f.flow) as flow from Flow f group by f.zone_id) o on o.zone_id = z.id`);
await run(`create view SysTotal as
  select s.id as id, coalesce(t.zones, 0) as zones, t.largest as largest
    from Sys s left join (select zt.system_id as system_id, count(*) as zones, max(zt.flow) as largest from ZoneTotal zt where zt.system_id is not null group by zt.system_id) t on t.system_id = s.id`);

async function planMs(label, sql) {
	const t = performance.now();
	for await (const _ of db.eval(`select op from query_plan('${sql.replaceAll("'", "''")}')`)) { /* drain */ }
	console.log(`${label}: ${Math.round(performance.now() - t)} ms`);
}
await planMs('SysTotal whole', 'select * from SysTotal');
await planMs('SysTotal by key', 'select * from SysTotal where id = 1');
```

Fixed when `SysTotal by key` plans in about the time `SysTotal whole` takes.

# The likely fix

Per the comment in `characteristics.ts`, `physical.readonly` already propagates as AND-of-children, so `PlanNodeCharacteristics.hasSideEffects(rightSide)` answers the rule's question in constant time. Failing that, walk `getChildren()` alone, or keep a visited set. The fix stage's call which; other rules with the same children-then-relations walk are worth a grep while there.

SiteCAD's side once released: its irrigation views are written as a grouped union to avoid this, and it withdraws the rule that says so.
