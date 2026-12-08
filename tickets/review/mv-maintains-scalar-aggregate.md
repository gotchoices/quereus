description: A maintained count or sum with no group by is now kept up to date by adding and subtracting each changed row, instead of recounting the whole source table on every write; review the change and its edge cases.
architecture: docs/mv-maintenance.md#scalar-aggregates-no-group-by
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts (`buildScalarDeltaAggregatePlan`, `assertDeterministicAggregate`, `buildAggregateResidualPlan`, `buildDeltaAggregateDescriptor`, `buildMaintenancePlan`), packages/quereus/src/core/database-materialized-views-apply.ts (`computeDeltaAggregateOps`, `finalizeIdentity`), packages/quereus/src/core/database-materialized-views-plans.ts (`DeltaAggregateDescriptor.scalar`), packages/quereus/test/incremental/delta-aggregate.spec.ts, packages/quereus/test/incremental/maintenance-equivalence.spec.ts, packages/quereus/test/logic/53-materialized-views-rowtime.sqllogic, docs/mv-maintenance.md, docs/materialized-views.md, docs/todo.md
----
# Review: maintain a scalar (no `group by`) aggregate by delta

Reported from SiteCAD (`create materialized view LooseTotal as select count(*) as n from Loose` re-counted 20,000 rows per write, and could not be created at all past `materialized_view_rebuild_row_threshold`).

## What changed

A scalar aggregate is treated as the one group whose key is empty. It reuses the existing delta-aggregate machinery (the arithmetic fast path inside the `'residual-recompute'` arm) with the group key set to `[]`:

- **Builder** — `buildAggregateResidualPlan` hands a no-`group by` body to the new `buildScalarDeltaAggregatePlan`. It runs the aggregate determinism hard reject (now the shared `assertDeterministicAggregate`), returns `null` (→ floor) when the backing has a non-empty key (a user-declared key via `alter table … set maintained`), builds the delta descriptor with empty group/PK arrays, and accepts only `delta.retractionSafe && !delta.hasTighten`. The residual and the degrade-to-rebuild scheduler are one whole-body compilation (`compileOverSources`), because `compileResidual` cannot inject an empty key filter. Sound set is `['delta-aggregate']` only. `buildMaintenancePlan` now uses `fullRebuildScheduler ??=` so the body is not compiled twice.
- **Descriptor** — `DeltaAggregateDescriptor.scalar` (`groupColumns.length === 0`).
- **Flush** — `computeDeltaAggregateOps`: when the multiplicity witness finalizes to 0 and `d.scalar`, every column is reset to `finalize(identity)` (`finalizeIdentity`) and the row is upserted rather than deleted; decomposed columns (avg) then combine those to NULL. It deliberately does not use the arithmetic result, since `sum`'s absorbing decode witness would finalize the last retraction to `0` instead of NULL.
- **Docs** — new § "Scalar aggregates (no `group by`)" in `docs/mv-maintenance.md`; floor lists in that doc, `docs/materialized-views.md` § Current limitations and `docs/todo.md` narrowed to the scalar bodies that still use the floor.

Stays on the floor (unchanged): scalar `min`/`max`, `sum` over a nullable column, no `count(*)`, `having`, any non-aggregate output column. Parked as `backlog/feat-mv-scalar-aggregate-adds-inserts-without-a-recompute`.

## Tests added

- `delta-aggregate.spec.ts` › routing pins › "a scalar body that would recompute on retraction stays on the full-rebuild floor" — nullable-arg `sum`, `min`, and no-`count(*)` scalar bodies route to `'full-rebuild'` (the bodies whose retraction would be a whole-source read).
- `delta-aggregate.spec.ts` › "scalar aggregate (no group by)" › "emptying the source rewrites the row to the empty-input values" — create over an empty `v integer null` source with `count(*), count(v), sum(w), avg(w)`, insert, insert a NULL-`v` row, delete all; each step compared to the live body, plus an explicit `[0, 0, null, null]` final row. Also pins routing (`chosenStrategy === 'delta-aggregate'`, `delta.scalar`).
- same describe › "an OR FAIL abort mid-statement …" — the poisoned-accumulation path, which runs the whole-body residual over the empty key (a residual with no key filter is new). Confirmed by a temporary log probe that this test reaches `computeForwardResidualOps` with an empty key definition.
- same describe › "a scalar count over a grouped maintained table follows its producer" — MV over MV (`count(*), sum(c)` over a delta-aggregate producer), writes to the base table including group moves and emptying.
- `maintenance-equivalence.spec.ts` › `SCALAR_AGGREGATE_SHAPES` (count+sum, count+sum+avg, count with `where k > 5`) through `defineEquivalenceSuite` with random mutations, in-transaction and after rollback; `afterCreate` asserts each shape is on `'delta-aggregate'`, so the suite cannot silently test the floor.
- `53-materialized-views-rowtime.sqllogic` — the existing `ok_scalar` case's comment said "full-rebuild floor" (now wrong; it takes the delta path). Added a short write sequence on a new table `gs` (insert, delete all → `{c:0, s:null}`, insert again) so `yarn test:store` covers the empty-prefix stored-row read on the store host. Confirmed by a probe that the store run takes the scalar empty-input branch.

Mutation checks run: disabling the `d.scalar` branch fails the deterministic emptying test, the MV-over-MV test, and the `where k > 5` equivalence shape.

## Validation run

- `yarn workspace @quereus/quereus lint` — clean (eslint + test typecheck); `tsc --noEmit` on src clean.
- `yarn workspace @quereus/quereus test` — 11307 passing, 23 pending.
- `yarn workspace @quereus/quereus test:store` — 11300 passing, 30 pending (run before the sqllogic addition); the edited `53-materialized-views-rowtime.sqllogic` was re-run afterwards in both memory and store modes and passes.

## Known gaps / things to look at

- The random equivalence suite rarely empties `src` completely for the two unfiltered shapes (three seeded rows, ids 1–6); only the `where k > 5` shape reliably reaches multiplicity 0 there. The deterministic tests cover emptying for the unfiltered bodies.
- `binding` is `{ kind: 'group', groupColumns: [] }` as the plan ticket specified; `BindingMode` also has `{ kind: 'global' }`, which describes a scalar just as well. `binding` is not read by the apply path for this arm, so it only matters for readability.
- The cold inline path (REPLACE eviction with no statement batch) runs the whole-body residual for a scalar delta MV — a whole-source read per evicted row, with no threshold check. Accepted by the plan as rare; not measured.
- No scalar-specific test for a user-declared non-empty key on the maintained table (`alter table … set maintained` over a scalar body) — the builder returns `null` there by inspection.
- `sum` over a NOT NULL column whose values are REAL still fails the exact-domain gate → floor, same as grouped.
