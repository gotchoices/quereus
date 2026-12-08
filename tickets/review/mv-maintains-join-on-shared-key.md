description: A maintained join, left join, exists or not-exists between two tables keyed by the same columns used to be rebuilt in full on every write; it now recomputes only the key a write touched. Review the new maintenance path, and a small fix to grouped counts over a NULL group that this work uncovered.
architecture: docs/mv-maintenance.md#shared-key-join-two-tables-joined-on-a-key-unique-on-both
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts (`buildSharedKeyJoinPlan`, `collectSharedKeyPairs`, `pairKeepsKeysUnique`, `mapBackingKeyToPairs`, `preservedJoinSides`, `assertDeterministicJoinProjection`, `compileResidualOnAll`, `compileKeyedResidual`, `tryBuildBoundedDeltaArm`), packages/quereus/src/planner/analysis/key-filter.ts (`injectKeyFilterVariantsOnAll`, `KeyFilterTarget`), packages/quereus/src/core/database-materialized-views-plans.ts (`SharedKeyJoinPlan`, `ForwardKeySide`), packages/quereus/src/core/database-materialized-views-apply.ts (`collectForwardResidualKeys`, `applyForwardResidual`, `accumulateResidualKeys`, `sharedKeySide`, `computeDeltaAggregateOps`, `forwardKeyFor`), packages/quereus/src/core/database-materialized-views-analysis.ts (`findLogicalJoin`, `planSourceBases`), packages/quereus/src/core/database-materialized-views.ts (`applyMaintenancePlan`), packages/quereus/test/incremental/maintenance-equivalence.spec.ts, packages/quereus/test/logic/53.6-materialized-view-nullable-group-key.sqllogic, packages/quereus/test/runtime/maintained-parent-fk.spec.ts, docs/mv-maintenance.md, docs/incremental-maintenance.md, docs/materialized-views.md, docs/mv-schema-change.md
----

# Review: maintain a join of two tables on their shared key

Reported from SiteCAD (its tag view needs `Loose = EntityTagN not exists EntitySharedN` and `LooseRows = Loose join Entity`). Both bodies now register as `'shared-key-join'` instead of `'full-rebuild'`.

## What was built

A sixth maintenance arm, `'shared-key-join'`. It applies when a body joins two distinct tables `L` and `R` with one join of type inner, left, right, semi (`exists`) or anti (`not exists`, or `left join … where r.k is null`), and:

- every backing-PK column resolves to a column of a side the join preserves (inner: either side; left/semi/anti: `L`; right: `R`) and lands on its own `ON` equality pair;
- each pair has the same logical type on both sides, `collationsMatch`, and a comparison collation that refines both columns' declared collations;
- the pair columns are a unique key of each table (`isUnique` over the table reference: primary key, or non-partial UNIQUE over NOT NULL columns);
- no aggregate; the `ON` and `WHERE` are deterministic (else `null`, so the body goes to the floor); a non-deterministic projection is a hard reject, as in the other join arm.

Maintenance: the residual is the body with the key filter injected on **both** table references (`injectKeyFilterVariantsOnAll`, the i-th key column of each side bound to the same `pk{i}`; the null-key form exists if either side's key reads nullable). A write to either table derives OLD ∪ NEW keys from its own key columns (`sharedKeySide` → the plan's own columns for `L`, `lookupSide` for `R`) and runs the unchanged forward kernel (`computeForwardResidualOps`): upsert the returned row, or delete the key. Both sides accumulate into the one `entry.forward` map of the statement batch. The plan is indexed under both bases. `tryBuildBoundedDeltaArm` tries this arm before `buildJoinResidualPlan`, so an inner join on a foreign key that is also both primary keys takes it.

`compileResidual` now delegates to a shared `compileKeyedResidual`; `injectKeyFilterVariants` is a one-target wrapper over `injectKeyFilterVariantsOnAll`. The projection determinism loop moved out of `buildJoinResidualPlan` into `assertDeterministicJoinProjection`, shared by both join arms.

## Out-of-scope fix included: delta-aggregate over a NULL group

The SiteCAD cascade test exposed a defect in the existing delta-aggregate fast path, reproduced with a single MV and no joins: `select k, count(*) from t group by k` with `k` nullable; insert two NULL-`k` rows, delete one → the MV reads `-1`. Cause: `computeDeltaAggregateOps` reads the stored group row with an `equalityPrefix` seek, and the memory scan layer matches a NULL prefix component against nothing (`scan-layer.ts:444`), so the stored row reads as absent and the delta folds from the identity (inserts into an existing NULL group were wrong too: the stored count was overwritten by the statement's delta). Fix: a group whose key holds a NULL always falls back to its residual key (which has the NULL-safe form). The `forwardKeyFor` helper replaces the duplicated "missing forward key" internal error. Regression: a new section at the end of `53.6-materialized-view-nullable-group-key.sqllogic` (verified to fail without the fix: expected `c: 3`, got `c: 1`). Documented under *Delta-aggregate fast path → NULL group keys* in `docs/mv-maintenance.md`. Not filed as a ticket because it is fixed here; the reviewer should judge whether the fix belongs in this change.

## Tests added or changed

- `maintenance-equivalence.spec.ts` § *Materialized-view maintenance equivalence (shared-key join)*: one table-driven block over six join forms (inner, left, right, anti via `not exists`, anti via `left join … where p.id is null`, semi via `exists`), each with: the plan registers as `'shared-key-join'`; a deterministic "delete the `p` row while the `t` row stays" step; a fast-check property (40 runs) of insert / payload update / key-changing update / delete / multi-row range update on both tables, asserted mid-transaction and after rollback. Plus: an inner join whose foreign key is both primary keys selects `'shared-key-join'` over `'join-residual'`; a composite key declared `(x, y)` on one side and `(y, x)` on the other, projected `y` before `x`, through a deterministic sequence with a key-changing update on each side.
- Same file, § *(shared-key join over maintained group-by sources)*: the SiteCAD chain (`EntityTag` → two `group by entity_id` count MVs → `not exists` MV → inner join with `Entity`). Asserts both join MVs register as `'shared-key-join'`, and all four MVs equal their bodies after: one statement giving entity 1 its first shared tag (both count MVs change at key 1) and entity 3 its first tag (one count MV changes); entity 1 losing its last shared tag; entity 3's row deleted while its tags remain; NULL-`entity_id` tags (a NULL group in both count MVs, never matched by the joins); the NULL group losing its shared tag; then rollback.
- `53.6-materialized-view-nullable-group-key.sqllogic`: the delta-aggregate NULL-group regression above.
- `maintained-parent-fk.spec.ts` § *full-rebuild floor arm*: its floor body `where id in (select g from gate)` decorrelates to a semi join of two primary keys, which the new arm now takes. `gate.g` became a non-key column so the suite still exercises the floor.

## Validation run

- `yarn workspace @quereus/quereus lint`: clean.
- `yarn workspace @quereus/quereus test`: 8960 passing, 13 pending; the one failure seen (`maintained-parent-fk.spec.ts`, explained above) fixed and the file re-run green. `announced-result-types.spec.ts` (its `a left join b on b.id = a.id` MV now takes this arm) passes unchanged.
- MV sqllogic files `53*` against the LevelDB store module (`QUEREUS_TEST_STORE=true`): passing. The whole `yarn test:store` was not run.

## Known gaps and judgment calls for the reviewer

- **Behaviour change under `pragma nondeterministic_schema`.** An outer/semi/anti shared-key body with a non-deterministic projection used to reach the floor, which accepts it under the pragma; it now hits this arm's hard reject, as single-source and 1:1-join bodies already do. Consistent with the other arms, but a change.
- **Non-deterministic `ON` condition** returns `null` (floor) — a gate the ticket did not list; added because the residual embeds the `ON` condition.
- **Collation check** (`pairKeepsKeysUnique`) compares the pair's collation to each column's *declared* collation, relying on `relationTypeFromTableSchema` only promoting a UNIQUE whose enforcement collation covers the declared one. No test covers a NOCASE shared key or the collation-equal / byte-different dedup case (two recomputes, second upsert suppressed); both argued by inspection.
- **NULL key path** is covered only through the SiteCAD cascade (single-column key, group-by sources). No composite-key NULL case.
- **Cost gate** uses the left table's row stats only, like `'join-residual'`.
- **Cross join keyed in `WHERE`** floors; a `NOTE:` tripwire sits in `buildSharedKeyJoinPlan`. Comma joins (`from a, b`) are not parsed at all today.
- **Schema change** dropping the UNIQUE a side rests on: by inspection, `docs/mv-schema-change.md` recompiles dependents and re-runs arm selection (one clause added to that doc). Not tested.
- **Degrade-to-rebuild, `OR FAIL` flush, REPLACE-eviction cold path**: generic over residual arms (`applyResidualBatch`, `flushDeferredMaintenance`, `applyMaintenancePlan`); checked by inspection and type exhaustiveness, not by a dedicated test.
- Read-side rewrite (`matchJoinFragmentToMv`) is untouched; it proves its own 1:1 join.
