description: A maintained total with no group by that uses min, max, or a sum over a column that can hold nulls (or has no count) is still recomputed from every row on each write; it could add an inserted row in one step and recompute only when a row is removed.
prereq: mv-maintains-scalar-aggregate
architecture: docs/mv-maintenance.md#delta-aggregate-fast-path-arithmetic-maintenance-zero-source-reads
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts (`buildScalarDeltaAggregatePlan`, `buildDeltaAggregateDescriptor` multiplicity-witness gate), packages/quereus/src/core/database-materialized-views-apply.ts (`computeDeltaAggregateOps` retraction fallback), packages/quereus/src/planner/cost/index.ts (`isFullRebuildPathological`)
tradeoffs: Deletes still read the whole source, so the gain is only for insert-heavy workloads, and admitting these bodies means deciding how the row-count threshold applies to a plan that is sometimes a full read.
----
# Scalar aggregates that cannot retract arithmetically

`mv-maintains-scalar-aggregate` gives a no-`group by` aggregate the add-and-subtract (delta) maintenance path only when every column can be retracted arithmetically and a `count(*)` is stored. These scalar bodies stay on the full-rebuild floor (whole body re-read per writing statement, and refused at create past `materialized_view_rebuild_row_threshold`):

- `select max(ts) from Log` — `min`/`max` cannot undo a removed extreme;
- `select count(*), sum(v) from T` with `v` nullable — the stored sum cannot tell whether the last non-NULL contribution was removed;
- `select sum(v) from T` — no `count(*)`, so emptiness cannot be detected.

All three are exact on **insert**: merging a new row into the stored value is cheap and correct, and an insert can never empty the group. Only a retraction (delete, or the old image of an update) needs a recompute, and for a scalar the recompute is the whole body.

## Wanted

- An insert-only statement maintains these bodies arithmetically (no source read).
- A statement containing any retraction recomputes the one row from the whole body (the plan already carries that scheduler as its residual).
- The create-time size reject still has a meaning for them: decide whether past the threshold they are refused (as now), admitted (deletes cost one full read, like the floor today), or admitted with the reject applied only when the workload is retraction-heavy. Recommended starting point: keep the reject — the threshold's purpose is to refuse a per-write full read, and deletes would still do one.
- For the no-`count(*)` case the multiplicity witness is not needed on the insert-only path; the retraction path recomputes and so needs none either.

Reported need: none yet beyond the SiteCAD count case, which the prereq covers.
