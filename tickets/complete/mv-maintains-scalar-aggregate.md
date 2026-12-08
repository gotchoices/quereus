description: A maintained count or sum with no group by is now kept up to date by adding and subtracting each changed row, instead of recounting the whole source table on every write, and such a view can now be created over a table of any size.
architecture: docs/mv-maintenance.md#scalar-aggregates-no-group-by
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts (`buildScalarDeltaAggregatePlan`, `assertDeterministicAggregate`, `buildAggregateResidualPlan`, `buildDeltaAggregateDescriptor`, `buildMaintenancePlan`), packages/quereus/src/core/database-materialized-views-apply.ts (`computeDeltaAggregateOps`, `finalizeIdentity`), packages/quereus/src/core/database-materialized-views-plans.ts (`DeltaAggregateDescriptor.scalar`), packages/quereus/test/incremental/delta-aggregate.spec.ts, packages/quereus/test/incremental/maintenance-equivalence.spec.ts, packages/quereus/test/materialized-view-diagnostics.spec.ts, packages/quereus/test/logic/53-materialized-views-rowtime.sqllogic, docs/mv-maintenance.md, docs/materialized-views.md, docs/todo.md
----
# Complete: maintain a scalar (no `group by`) aggregate by delta

Reported from SiteCAD: `create materialized view LooseTotal as select count(*) as n from Loose` re-counted 20,000 rows per write, and could not be created at all past `materialized_view_rebuild_row_threshold`.

## What landed

Implemented in `ticket(implement): mv-maintains-scalar-aggregate`; review adjustments below.

A scalar aggregate is the one group whose key is empty. `buildAggregateResidualPlan` hands a no-`group by` body to `buildScalarDeltaAggregatePlan`, which builds the delta-aggregate descriptor with empty group/PK arrays and accepts only a descriptor that is retraction-safe with no tighten column; anything else (scalar `min`/`max`, `sum` over a nullable column, no `count(*)`, `having`, a non-aggregate output column, a user-declared backing key) returns `null` to the full-rebuild floor. The plan's whole-body compilation serves as both its residual (poisoned OR FAIL accumulation, cold inline path) and its degrade-to-rebuild scheduler. At flush, a multiplicity of 0 on a scalar body (`DeltaAggregateDescriptor.scalar`) upserts the empty-input row (each column's finalized identity, then decomposed columns such as `avg` combined over those) instead of deleting the row.

Follow-up for the floor-bound scalar bodies is parked as `backlog/feat-mv-scalar-aggregate-adds-inserts-without-a-recompute`.

## Review findings

**Read:** the full implement diff (builders, apply, plans, tests, docs), plus the code it leans on: `findAggregate`, `hasFilterAboveAggregate` (the `having` gate), `selectMaintenanceStrategy`, `shouldDegradeToRebuild`, `applyResidualBatch` (delta path bypasses degrade), `computeForwardResidualOps` / `residualRowMatchesKey` with an empty key (slice = the whole-body row, upserted), `applyMaintenancePlan`'s cold `applyForwardResidual` dispatch, and every consumer of `BindingMode`.

**Correctness — no defects found.** Checked: `having` reaches the floor through `hasFilterAboveAggregate`; non-aggregate output columns fail the descriptor; an absent stored row folds from identity; an emptied row upserts identity values, so `sum`'s absorbing decode witness cannot leave `0` where the body yields NULL; the next insert decodes the stored NULL/0 correctly (pinned by the sqllogic sequence, which also runs under `test:store`); the delta path skips the degrade-to-rebuild crossover, and a poisoned accumulation has one key, below the 3-key degrade floor.

**Fixed inline (minor):**
- `chosenStrategy` came from `selectMaintenanceStrategy(['delta-aggregate'], …)`, a cost gate with one option. Replaced with the literal, with a one-line reason.
- `binding` was `{ kind: 'group', groupColumns: [] }`; changed to `{ kind: 'global' }`, which `BindingMode` documents as "re-runs once when any dependency table changes", which is what a scalar body does. Nothing reads `binding` for this arm, so this only affects readability (the implement handoff raised the same point).

**Test added:** `materialized-view-diagnostics.spec.ts` › size reject › "does not size-reject a scalar aggregate that retracts by arithmetic, only one left on the floor". This reproduces the reported symptom directly: with the threshold at 2 over 5 analyzed rows, `count(*), sum(v)` creates and maintains a delete, while `count(*), min(v)` is still rejected with the threshold diagnostic. It fails on the pre-change code by construction, because the scalar body went to the floor and hit the size reject.

**Implementer's tests:** kept. The routing pins cover the descriptor gate's branches (nullable sum, min, no witness). The deterministic emptying, OR FAIL, and MV-over-MV tests each cover a distinct path, and the implementer's mutation check showed they fail without the `d.scalar` branch. The equivalence suite's `afterCreate` assertion stops it from testing the floor without anyone noticing. None of them only restates the implementation.

**Tripwire:** the cold inline path (REPLACE eviction with no statement batch) runs the whole-body residual once per change, with no row-threshold check. It is fine while that path stays rare. Recorded as a `NOTE:` in `buildScalarDeltaAggregatePlan`, at the body compilation.

**Docs:** re-read `docs/mv-maintenance.md` (new § Scalar aggregates, arm 2 bullet, floor paragraph, shape list), `docs/materialized-views.md` § Current limitations and `docs/todo.md`; all match the code. Also checked `docs/incremental-maintenance.md` (around line 315), which lists "scalar aggregate" among floor shapes in the coverage-net history. It stays accurate because that suite's scalar shape uses `min`/`max` and is still on the floor. No doc changes were needed for the review edits.

**Known gaps carried from implement (accepted, not ticketed):** the random equivalence suite rarely empties `src` for the two unfiltered shapes, but the deterministic tests cover emptying. There is no scalar-specific test for a user-declared backing key, which returns `null` and is clear from reading the code. A REAL-valued `sum` stays on the floor because of the exact-domain gate, the same as for grouped bodies.

**Not applicable / nothing found:** resource cleanup (no new handles), error handling (the determinism hard reject is shared unchanged through `assertDeterministicAggregate`), type safety (no casts beyond the existing `ctx as unknown as Database` pattern), file size (no file got materially larger).

## Validation

- `yarn workspace @quereus/quereus lint`: clean.
- `yarn workspace @quereus/quereus test`: 11308 passing, 23 pending.
- `test:store` was not re-run in review. The review edits touch only plan fields that the apply path does not read for this arm, plus a comment and a memory-backed spec. The implementer ran the store suite and the edited sqllogic in both modes.
