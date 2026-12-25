---
description: A named query is run again for each row of a join (9.7 seconds where 0.06 is possible), an `exists` that does not depend on the outer row likewise, and totals take about 30 % longer because log text is built although logging is off.
architecture: docs/runtime-caching.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: performance
likelihood: common
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Queries repeat work that one run would do

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| A query named in `with` is run again for each row of a join. Writing `as materialized` avoids it. | Joining to a named total. | small |
| An `exists` that does not depend on the outer row is run again for each row. | Such a condition on large tables. | small |
| Totals take about 30 % longer than needed, because log text is built although logging is off. | Everyone. A few lines. | small |

**Where to look:** packages/quereus/src/planner (materializing a `with` query and an uncorrelated subquery on the inner side of a loop), src/runtime/emit/aggregate. This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

# Reproduction

**A query named in `with` is run again for each row of a join**

```js
await db.exec('create table item (id integer primary key, x integer)');
await db.exec('create table big (id integer primary key, kind integer, x integer)');
await db.exec('insert into item values ' + Array.from({ length: 210 }, (_, i) => `(${i}, ${i * 10})`).join(','));
await db.exec('insert into big values ' + Array.from({ length: 10000 }, (_, i) => `(${i}, ${i % 4}, ${i})`).join(','));
```

```sql
with bands as (select kind, min(x) lo, max(x) hi from big group by kind)
select item.id, bands.kind from item left join bands on item.x between bands.lo and bands.hi order by item.id, bands.kind;
-- today: 9,689 ms; the body runs once for each row of item
-- expected: about 59 ms, as with `bands as materialized (…)` or with the body written as a subquery in the join
```

**An `exists` that does not depend on the outer row**

```js
await db.exec('create table item (id integer primary key)');
await db.exec('create table lock (id integer primary key, state text)');
await db.exec('insert into item values ' + Array.from({ length: 2000 }, (_, i) => `(${i + 1})`).join(','));
await db.exec('insert into lock values ' + Array.from({ length: 2000 }, (_, i) => `(${i + 1}, 'free')`).join(','));
```

```sql
select * from item where not exists (select 1 from lock where state = 'held');
-- today: 3.4 s, 4,000,000 rows read from lock
-- expected: about 11 ms and 2,000 rows, as for:
select * from item where (select 1 from lock where state = 'held' limit 1) is null;
```

**Log text is built although logging is off**

```js
await db.exec('create table t (id integer primary key, g integer, x integer)');
await db.exec('insert into t values ' + Array.from({ length: 20000 }, (_, i) => `(${i}, ${i % 10}, ${i % 7})`).join(','));
for await (const r of db.eval('select g, sum(x) from t group by g')) { /* read all */ }
// today, with a counter in logContextPush and logContextPop (packages/quereus/src/runtime/utils.ts): 20,030 calls each, and each builds its text
// expected: no text is built while the logger is off; a query over 5 columns then takes 58 ms, not 82, and one over 50 columns 304 ms, not 440
```
