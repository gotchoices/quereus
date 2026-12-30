----
description: A lookup written inside a join's ON condition still runs again for every pair of rows instead of once in one pass; extend the existing one-pass rewrite to cover it.
files: packages/quereus/src/planner/rules/subquery/rule-scalar-agg-decorrelation.ts, packages/quereus/src/planner/rules/subquery/rule-subquery-decorrelation.ts, packages/quereus/src/planner/nodes/join-node.ts
tradeoffs: It widens a rewrite that already fires unconditionally, enlarging the surface feat-decorrelation-cost-model must later gate, and the column-index bookkeeping in these rules is where past defects have come from.
----

# Decorrelate the remaining per-row subquery site

Quereus rewrites a correlated subquery — one that references the outer query's current row —
into a join, so the inner table is scanned once instead of once per outer row. That rewrite
already covers the SELECT list, WHERE, HAVING, ORDER BY (scalar-aggregate → grouped left join)
and EXISTS/IN in WHERE and the SELECT list (→ semi/anti or existence-flag join).

This ticket had a second part, an ORDER BY subquery that reads a column the select list leaves
out. `bug-sorting-by-an-alias-and-an-unselected-column-fails-or-sorts-wrongly` delivered it by
putting that sort below the projection. Such a subquery still runs once per row when the query
has a window function, or when another key names a non-deterministic output column.

## Gate: cost model comes after, not with, this ticket

`backlog/feat-decorrelation-cost-model` — a cost/statistics gate so a query with very few
outer rows and a huge indexed inner table can keep the cheaper per-row plan — **should run
after this ticket, not be merged into it.** Adding the new match site first, then gating all
of them once, is strictly less work than gating a moving target; and a gate designed before
the last site exists would have to be revisited anyway. Treat it as the follow-up that closes
the decorrelation work, not as a prerequisite.

## Correlated subquery in a join's ON condition

```sql
select *
from a join b on b.x = (select max(c.v) from c where c.k = a.k)
```

Here the subquery is evaluated for every `(a, b)` candidate pair the join considers —
potentially far more times than once per outer row.

This site is materially harder and lower-value than the others:

- **Correlation can reach either side of the join** (`a` and/or `b`), not a single "outer".
  Which relation the grouped/decorrelated subtree must join against, and where in the join
  tree the new join lands, depends on which side(s) the subquery references — a genuinely
  different placement problem than the single-outer sites.
- **The subquery lives inside a join predicate**, not a Filter/Project/Sort/Aggregate
  expression tree, so the anchor and the rewrite (splitting the ON condition, re-associating
  joins) are new machinery, not a reuse of the existing `decorrelateAll` /
  `extractExistsCorrelation` helpers.
- **Interaction with join reordering / physical selection** is unexplored: a decorrelated
  subquery-join nested inside another join's ON condition may block or complicate hash/merge
  selection and equi-pair extraction.

**What a plan pass should resolve:**

- Which correlation topologies to support first (correlate to one side only is the tractable
  slice; both-sides correlation may stay per-pair).
- Where the new join lands relative to the enclosing join (below the referenced side? above
  the whole join with a rewritten condition?).
- Whether to restrict to scalar-aggregate subqueries (reuse the grouped-join rewrite)
  initially and defer EXISTS/IN-in-ON separately.
- Cost/benefit: how often this shape occurs in practice vs the plumbing cost — it may warrant
  a narrower first cut or remaining low-priority.

## Promotion

Promote to `plan/` when the shape is observed to matter. Until then such a query is
correct, just not decorrelated.
