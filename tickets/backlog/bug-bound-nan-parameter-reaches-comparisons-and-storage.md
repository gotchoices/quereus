---
description: A JavaScript NaN bound to a statement parameter stays NaN, while every other NaN Quereus produces becomes NULL, so it reaches comparisons (where it equals every number) and memory-table storage, and the same query answers differently depending on whether an index is used.
files:
  - packages/quereus/src/util/comparison.ts       # compareNumbers — its NOTE names "a bound parameter that skips affinity" as the case that breaks it
  - packages/quereus/src/core/param.ts            # parameter binding
  - packages/quereus/src/core/statement.ts        # parameter binding / validateParameterTypes
  - packages/quereus/src/runtime/emit/binary.ts   # arithmetic already maps non-finite results to NULL
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: NaN only arrives when a host binds a JavaScript NaN, and mapping it to NULL changes what such a statement returns (an equality that today matches every number would match nothing), so a maintainer may prefer to reject the bind with an error instead.
---

Filed from the lamina board (lamina ticket `bug-typed-real-nan-parameter-seek-throws`).

# What is wrong

`compareNumbers` (`util/comparison.ts`) answers 0 when neither `<` nor `>` holds, so a NaN operand compares equal to every number. Its NOTE says this is unreachable because arithmetic maps non-finite results to NULL and the affinity paths reject NaN, and that "a bound parameter that skips affinity" would break it. A bound parameter does skip it, on published 5.5.0:

```js
import { Database } from '@quereus/quereus';
const db = new Database();
// arithmetic NaN becomes NULL
for await (const r of db.eval('select 1e309 - 1e309 as v')) console.log(r);             // { v: null }
// a bound NaN does not
for await (const r of db.eval('select :p is null as n, typeof(:p) as t', { p: NaN })) console.log(r); // { n: false, t: 'real' }
// and a memory table stores it
await db.exec('create table mm (id integer primary key, v real null)');
await db.exec('insert into mm values (1, :p)', { p: NaN });
for await (const r of db.eval('select v is null as n, typeof(v) as t from mm')) console.log(r);      // { n: false, t: 'real' }
```

Consequences measured from lamina's parity tests against the memory module (table `t (id integer primary key, x real null)` holding 1.5, 2.5, 3.5 and a NULL):

- With no index on `x`, `where x = :p`, `x >= :p`, `x <= :p` bound to NaN return every non-null row and `x > :p`, `x < :p` return none — the comparison's answer.
- With an index on `x` (a `unique (x, z)` constraint), `where x = :p` bound to NaN returns no rows, and on a `real primary key` column `k = :p` returns no rows where the comparison says every row: the BTree binary search stops wherever `compareNumbers` first answers 0.
- A NaN stored in a `real primary key` sorts first in that table's key order (`select v from rp` on keys NaN, 1.5, 2.5 returned the NaN row first).
- The planner treats an equality on a unique column as yielding at most one row, while the comparison lets a NaN equality match every row.
- The ORDER BY consequences of that, and of treating an equality-bound column as constant, measured 2026-11-18 on 5.5.0 (lamina review of `bug-typed-real-nan-parameter-seek-throws`). Table `dq (a integer, x real, z integer, v text)`, rows `(1, 1.5, 1, 'a')`, `(1, 2.5, 1, 'b')`, `(1, 2.5, 2, 'c')`, `(1, 3.5, 1, 'd')`, `(2, 1.5, 1, 'e')`, p bound to NaN:
  - With `primary key (a, x desc, z)` (lamina module), `where a = 1 and x = :p and z = 1 order by v` returns `d, b, a`: the Sort is dropped because the whole key is bound by equalities, so at most one row is assumed. With `limit 2` the query returns `d, b` where the sorted answer is `a, b`, so the LIMIT keeps the wrong rows.
  - With `v text primary key` (memory module, a scan), `where a = 1 and x = :p order by a, x desc, z` returns `a, b, d, c`, sorted by `z` alone: `a` and `x` were dropped from the sort keys as constants, so the result is not in `x desc` order.

So one query gives different rows depending on the access path, and `delete from t where x = :p` bound to NaN deletes every non-null row on a scan but at most one through an index.

# Expected

A NaN never becomes a SQL value, consistently with arithmetic. The recommended fix is to map a NaN bound to a parameter to NULL at bind time, which is what SQLite does (it binds a NaN double as NULL) and what Quereus's own arithmetic does. Then `x = :p` with NaN matches no row on every access path, and a NaN can no longer be stored. Rejecting the bind with an error is the alternative, if a silent NULL is judged too surprising.

# Why lamina cares

Lamina's module currently has to answer a NaN seek argument itself, and it follows the comparison (every number matches), because that is what Quereus answers above a scan. If Quereus maps a bound NaN to NULL, lamina's NaN handling stops being reachable and lamina needs no change: a NULL argument already gives zero rows.
