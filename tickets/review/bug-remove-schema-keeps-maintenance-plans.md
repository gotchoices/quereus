description: Removing (detaching) a schema now shuts down the automatic-update machinery of the maintained tables it held, and marks stale any maintained table elsewhere that read from it; review the fix.
architecture: docs/materialized-views.md
files: packages/quereus/src/schema/manager.ts (`removeSchema`), packages/quereus/src/core/database-materialized-views.ts (`releaseSchema`, `rebuildConstraintValidatorsWhere`, `rebuildConstraintValidatorsFor`), packages/quereus/src/core/database.ts (`releaseSchemaMaintenance`), packages/quereus/test/schema/remove-schema-maintenance.spec.ts, docs/mv-schema-change.md, docs/schema.md, docs/materialized-views.md
repro: verified
----

# Review: `removeSchema` releases maintenance plans

## What was wrong

`SchemaManager.removeSchema` (DETACH) fires no schema change event, and the `MaterializedViewManager` learns about drops only from those events. So after removing a schema:

- the row-time maintenance plans of its maintained tables stayed indexed under their source tables, and the next write to any such source threw `Internal error: backing table 'X' … not found` — e.g. `aux.M` over `main.S`, remove `aux`, then every `insert into main.S` failed;
- a maintained table in another schema whose body read the removed schema (`main.M` over `aux.S`) stayed live (`isMaintenanceLive` true) instead of going stale as on `drop table aux.S`;
- a derived-row CHECK/FK validator that named a removed table (FK parent / subquery-CHECK target) was not rebuilt.

## What changed

- `MaterializedViewManager.releaseSchema(schemaName)` applies what a `table_removed` / `view_removed` per object would have, in this order: release every `rowTime` plan whose key is in the schema; mark stale every remaining maintained table whose `derivation.sourceTables` or `sourceViews` names an entry in the schema (same `markMaterializedViewStale` transition, so the backing invalidation cascades down MV-over-MV chains); rebuild every validator whose `dependencyTables` names an entry in the schema. Schema membership is tested with `splitQualifiedSourceName(...).schemaName`.
- The validator-rebuild loop of `rebuildConstraintValidatorsFor` moved into `rebuildConstraintValidatorsWhere(affected, cause)` (predicate form) so `releaseSchema` can match by schema instead of by one table name. `rebuildConstraintValidatorsFor` keeps its signature and doc comment.
- `Database.releaseSchemaMaintenance(schemaName)` — `@internal` passthrough.
- `removeSchema` calls it after `schemas.delete` and the existing FK-cache resets (so a rebuilt validator resolves the parent as absent). A `NOTE:` there records that the other schema-event listeners (watcher, auto-analyze, cardinality feedback, assertion evaluator) also miss DETACH, and that a `schema_removed` event is the general fix if one of them turns out to misbehave.
- `Database.unregisterMaterializedView` stays `@internal`; SiteCAD's workaround (calling it before `removeSchema`) is now unnecessary but harmless.
- Docs: `docs/mv-schema-change.md` (new paragraph: removing a schema counts as dropping each of its tables and views; re-attaching does not revive a stale dependent, `refresh` does), `docs/schema.md` `removeSchema` row, one sentence in `docs/materialized-views.md` § Schema-change staleness.

## Tests

- `test/schema/remove-schema-maintenance.spec.ts` (written in the fix stage, was failing, now passes):
  - *releases a removed chain* — `aux.EntityTag` (from `main.Entity`) → `aux.TagCount`; after `removeSchema('aux')` both plans are released, `insert into main.Entity` succeeds, and the chain re-declared under a fresh `MemoryTableModule` maintains to the full-rebuild result.
  - *marks a maintained table in another schema stale* — `main.M` over `aux.S`; `isMaintenanceLive('main','M')` is false after removal.
- No test added for the validator arm. Checked ad hoc with a throwaway spec (deleted): `main.M (p references aux.P(id)) maintained as select … from main.S`, remove `aux`; `M` stays live, a non-NULL `p` insert into `main.S` fails with `FOREIGN KEY constraint failed: _fk_M_p — row derived into maintained table 'main.M' references a missing 'aux.P'`, a NULL `p` is admitted. The reviewer may decide that deserves a pinned test.

Validation run: `yarn workspace @quereus/quereus test` — 11260 passing, 23 pending, 0 failing; `yarn lint` in `packages/quereus` — clean.

## Things worth a reviewer's look

- `releaseSchema` runs `markMaterializedViewStale` on dependents that may already be stale (no skip), matching the `table_removed` arm, which re-emits the backing invalidation idempotently.
- A plan indexed in `rowTimeBySource` under a removed-schema base whose maintained table does not list that base in `sourceTables` would not be released. I believe every plan's source bases are a subset of `sourceTables` (the 1:1-join lookup base is a source table too) but did not prove it.
- Calling `removeSchema` after `db.close()` would still walk maintained tables and emit invalidation events through a disposed manager (its maps are empty). Not reachable from any engine path; no guard added.
- Only memory-module paths were run; `yarn test:store` was not run (no store-specific code touched).
