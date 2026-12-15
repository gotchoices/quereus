---
description: Inside a recursive walk, a join from the working table to a keyed table is planned as if the working table held hundreds of rows, so on a small site the step reads the whole keyed table on every level of the walk when one seek per row would do. SiteCAD's climb from a flagged boundary to its site root reads every entity four times per run at 500 entities.
architecture: docs/optimizer-costing.md
files:
  - packages/quereus/src/planner/nodes/recursive-cte-node.ts   # the NOTE: "deliberately no `estimatedRows`" — undefined for the CTE and so for its working-table reference
  - packages/quereus/src/planner/nodes/internal-recursive-cte-ref-node.ts   # the working table as the recursive step's join input
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts   # where the step's join is priced: the optimizer log reads "for 500 outer rows"
repro: measured in SiteCAD on 6.3.0 (row_trace through its in-process worker over Lamina, numbers below); a Quereus-only reproduction is described below but not run.
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-recursive-walk-scans-entity-on-every-level-of-a-small-site`, measured 2026-12-15 on 6.3.0). It is what is left of `bug-a-key-join-to-a-small-or-empty-table-reads-the-large-side-whole` (cause C there) after 6.2.0: the engine now knows the keyed table's size and still prefers the scan.

# The read

```sql
with recursive chain(boundary_id, parent_id) as (
    select F.entity_id, F.entity_id from CutLimit F
  union
    select C.boundary_id, P.component_id
    from chain C join Entity P on P.id = C.parent_id
    where C.parent_id != 1
  )
select
  (select B.polygon from Boundary B where B.entity_id = C.boundary_id) as polygon,
  (select B.holes from Boundary B where B.entity_id = C.boundary_id) as holes
from chain C
where C.parent_id is null
order by C.boundary_id
```

`Entity` is keyed on `id`. `CutLimit` holds one row, a boundary two components below its site root, so the walk takes four passes and its working table holds one row in each.

# Measured (6.3.0, SiteCAD over Lamina, `row_trace`, a fresh session per run)

| entities | run | `Entity` rows read | the step's join |
|---|---|---|---|
| 500 | 1 | 2,000 (4 × 500) | hash join over an index scan of `Entity` |
| 500 | 2 | 2,000 | hash join; `Entity` now planned at exactly 500 rows |
| 1,500 | 1 | 6,000 (4 × 1,500) | hash join over an index scan of `Entity` |
| 1,500 | 2 | 3 | index nested loop, a seek per row |

The optimizer log for the step: run 1 at 500, `Selecting hash join (… hash=800, …, index-nl=900 …) for 500 x 1000 rows`; run 2 at 500, `hash=600, index-nl=900 … for 500 x 500 rows`; run 2 at 1,500, `Selecting index-nested-loop join (cost=900) for 500 outer rows`. The outer side, the working table, is priced at 500 rows on every run, though it holds one. A seek per real row costs about 2 on that scale, so with the working table's real size the step seeks at every table size from the first run.

The same walk with nothing flagged reads no `Entity` row (the base case is empty, so the step never runs).

# Asked

Price the recursive step's join with an estimate of the working table that comes from the query rather than a default: the base case's row count is what the first pass holds, and here the base case is a scan of a one-row table whose size the engine already records. The NOTE in `recursive-cte-node.ts` is right that the CTE's total cardinality is not derivable; this asks only for the per-pass input the step's join sees.

Not a fix: reading `Entity` once ahead of the walk to teach the engine its size. At 500 entities the engine already knows the size (run 2) and still picks the scan, because the working table's estimate is what decides.

# Reproduction (Quereus only, not run)

A memory table `E (id integer primary key, parent integer null)` with 500 rows forming chains four deep, a one-row table `F (id integer primary key)` naming a leaf, and the walk above over them. Read `E` whole once so the engine records 500 rows, then run the walk and count with `select operation, count(*) from row_trace(?) group by operation`. Expected: about 4 `IndexSeek(E)` rows. Observed in SiteCAD: `IndexScan(E)` yields 2,000.
