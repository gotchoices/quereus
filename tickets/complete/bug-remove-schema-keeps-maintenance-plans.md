description: Removing (detaching) a schema now shuts down the automatic-update machinery of the maintained tables it held, and marks stale any maintained table elsewhere that read from it.
architecture: docs/materialized-views.md
files: packages/quereus/src/schema/manager.ts (`removeSchema`), packages/quereus/src/core/database-materialized-views.ts (`releaseSchema`, `rebuildConstraintValidatorsWhere`, `rebuildConstraintValidatorsFor`), packages/quereus/src/core/database.ts (`releaseSchemaMaintenance`), packages/quereus/test/schema/remove-schema-maintenance.spec.ts, docs/mv-schema-change.md, docs/schema.md, docs/materialized-views.md
repro: verified
----

# Complete: `removeSchema` releases maintenance plans

## What was wrong

`SchemaManager.removeSchema` (DETACH) fires no schema change event, and the `MaterializedViewManager` learns about drops only from those events. After removing a schema, its maintained tables' row-time plans stayed indexed under their sources (the next source write threw `backing table … not found`), maintained tables elsewhere that read the schema stayed live, and derived-row validators naming a removed FK parent / subquery-CHECK target were not rebuilt.

## What changed

- `MaterializedViewManager.releaseSchema(schemaName)` applies what per-object `table_removed` / `view_removed` events would have: releases every row-time plan keyed in the schema; marks stale every remaining maintained table whose `sourceTables` / `sourceViews` names an object of the schema (cascades down MV-over-MV chains through the usual backing invalidation); rebuilds every validator whose `dependencyTables` names a table of the schema.
- `rebuildConstraintValidatorsFor` delegates to a new predicate form `rebuildConstraintValidatorsWhere`.
- `Database.releaseSchemaMaintenance` (`@internal`) is called from `removeSchema` after the catalog delete and FK-cache resets. A `NOTE:` there records that other schema-event listeners also miss DETACH and that a `schema_removed` event is the general fix if one misbehaves.
- Docs: `docs/mv-schema-change.md`, `docs/schema.md` (`removeSchema` row), `docs/materialized-views.md` § Schema-change staleness.

## Review findings

Read the `ticket(implement): bug-remove-schema-keeps-maintenance-plans` diff first, then the surrounding listener, `releaseRowTime`, `markMaterializedViewStale`, `planSourceBases`, and `splitQualifiedSourceName`.

- **Correctness — checked, no defect.** Release, stale-marking and validator rebuild run in the right order: removed-schema plans go first, so `getAllMaintainedTables()` (already without the removed schema) only walks survivors, and stale-marked dependents are out of `rowTime` before the validator loop. Cross-schema MV-over-MV (`main.X` over `aux.M`) is caught because `aux.m` is in `main.X`'s `sourceTables`; transitive dependents are reached by `emitBackingInvalidation`. Logical-schema removal is caught through `sourceViews`. `removeSchema` is the only schema-removal site in any package (`grep removeSchema(|schemas.delete(`), so there is no second path to cover. The manager holds no per-MV state besides `rowTime` / `rowTimeBySource`, so nothing else leaks.
- **Implementer's open question (plan bases ⊆ `sourceTables`) — checked, accepted.** Both sets come from collecting table references in the body plan (`collectTableReferences` for the full-rebuild floor, `collectSourceTables` for `sourceTables`), and the existing `table_removed` arm relies on the same assumption. No change; a failure there would equally affect plain `drop table`.
- **Re-staling already-stale dependents** — matches the `table_removed` arm (idempotent re-emit); left as is.
- **`removeSchema` after `db.close()`** — not reachable from engine code; no guard added (agree with implementer).
- **Tests — one added.** The validator arm had no test. Added *rebuilds a derived-row FK validator whose parent was in the removed schema* to `remove-schema-maintenance.spec.ts`. With the rebuild line disabled it fails: the stale validator silently admits an orphan FK row (the memory module still holds `aux.P` after detach), so this pins a real wrong-result, not wiring. The two existing tests are the fix-stage reproductions and stay.
- **Docs** — all three touched docs read; they match the code. No other doc describes DETACH behaviour.
- **Hygiene / DRY / types** — the predicate extraction removes what would have been a duplicated rebuild loop; no `any`; comments state reasons, not narration. File `database-materialized-views.ts` is 1597 lines (`wc -l`), unchanged in character by this ticket's +30.
- **Tripwires** — none new; the implementer's `NOTE:` in `removeSchema` (other listeners missing DETACH) is the right home for that conditional concern.
- **Not run:** `yarn test:store` (no store-specific code touched).

Validation: `yarn workspace @quereus/quereus test` — 11261 passing, 23 pending, 0 failing; `yarn lint` in `packages/quereus` — clean.
