description: A maintained count or sum with no group by is recomputed from every source row on each write, though adding or removing one row only changes it by one; give it the same add-and-subtract maintenance grouped counts already have.
architecture: docs/mv-maintenance.md#delta-aggregate-fast-path-arithmetic-maintenance-zero-source-reads
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts (`tryBuildBoundedDeltaArm`, `buildAggregateResidualPlan` — the "scalar aggregate (no GROUP BY) … no bounded-delta group binding" return; `buildDeltaAggregateDescriptor`)
----

# Maintain a scalar (no `group by`) aggregate by delta

Reported from SiteCAD (its ticket `quereus-maintains-a-count-without-group-by`; one of three Quereus changes its tag view needs, with `feat-mv-maintains-join-on-shared-key` and `feat-mv-maintains-join-that-drops-unmatched-rows`).

## Need

```sql
create table LooseTotal using memory maintained as select count(*) as n from Loose
```

Today `buildAggregateResidualPlan` returns `null` for a no-`group by` aggregate, so it falls to the full-rebuild floor: every write to `Loose` re-counts it (156–161 ms at 20,000 rows in SiteCAD), and past `materialized_view_rebuild_row_threshold` it cannot be created.

## Proposed

Treat a no-`group by` aggregate as one group with the empty key and give it the delta-aggregate path when every aggregate in it can take it (`count`, `sum`, whatever `buildDeltaAggregateDescriptor` accepts). Only that path; `min`/`max` and others that need a recompute stay on the floor, since recomputing the one group reads the whole source anyway.

Differs from a grouped aggregate: the single row always exists — `count` 0 and `sum` null over an empty source — so it must exist after create-fill over an empty source and survive deletion of the last source row.

## Tests

Against a full rebuild after each step: create over an empty source, insert the first row, delete the last; one statement inserting and deleting; a `where` in the body; `count(col)` over a nullable column beside `count(*)`; a scalar count over another maintained table.
