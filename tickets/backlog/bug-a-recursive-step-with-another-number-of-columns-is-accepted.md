---
description: In a recursive query, the repeating part can return more or fewer columns than the starting part. It should be refused, as for any other union, but it runs and returns rows with missing or extra values.
architecture: docs/sql-select-cte.md
files:
  - packages/quereus/src/planner/building/with.ts   # `buildRecursiveCTE`: checks the declared column list against the starting queries only
repro: verified
severity: wrong-result
likelihood: unusual
difficulty: easy
tradeoffs: The query is a mistake by its author, who usually notices the odd rows at once; a refusal also makes a stored view with such a body fail when it is read.
---

# Reproduction

Run on 2026-12-29:

```sql
with recursive a(n, m) as (select 1, 2 union all select n + 1 from a where n < 3) select n, m from a;
-- today: {n: 1, m: 2}, {n: 2}, {n: 3}   (the later rows have no m)

with recursive a(n) as (select 1 union all select n + 1, 5 from a where n < 3) select * from a;
-- today: {n: 1}, {n: 2, col_1: 5}, {n: 3, col_1: 5}
```

# Expected

An error that names the CTE and the two column counts, as an ordinary `union` gives for operands of different width.
