description: Removing (detaching) a schema leaves the automatic-update machinery of its maintained tables running, so later writes to their source tables fail and re-declaring the same tables errors; removing a schema must shut that machinery down, and mark stale any maintained table elsewhere that read from the removed schema.
architecture: docs/materialized-views.md
files: packages/quereus/src/schema/manager.ts (`removeSchema`), packages/quereus/src/core/database-materialized-views.ts (`MaterializedViewManager`: `releaseRowTime`, `markMaterializedViewStale`, `rebuildConstraintValidatorsFor`, `subscribeToSchemaChanges`), packages/quereus/src/core/database.ts (`unregisterMaterializedView` ~3486, `markMaterializedViewStale`), packages/quereus/test/schema/remove-schema-maintenance.spec.ts (new, failing repro), docs/schema.md (§ removeSchema row ~140, § lens gate reset list ~261), docs/materialized-views.md
repro: verified
----

# `removeSchema` keeps the removed maintained tables' maintenance plans

Reported from SiteCAD (one `Database`, re-applies a schema's declaration over another store by `schemaManager.removeSchema(name)` then re-declaring; works around it today by calling the `@internal` `Database.unregisterMaterializedView` for each maintained table first).

## Cause

The `MaterializedViewManager` keeps two maps: `rowTime` (maintained-table key `schema.name` lowercased → compiled row-time maintenance plan) and `rowTimeBySource` (source table key → set of maintained-table keys whose plan reads it). Every write to a source table looks up `rowTimeBySource` and runs those plans. The manager learns about drops only through schema change events (`materialized_view_removed` releases a plan; `table_removed` on a source marks dependents stale).

`SchemaManager.removeSchema` (`manager.ts` ~785) clears the schema's tables, views, functions, assertions and lens slots and deliberately fires no change event (DETACH; the reverse-FK index and lens FK gate are reset directly there for the same reason). So nothing releases plans:

- **Arm 1 — removed maintained tables keep their plans.** Plans of maintained tables in the removed schema stay in `rowTime` / `rowTimeBySource`. The next write to any of their source tables runs the plan and throws `Internal error: backing table 'X' for materialized view 'X' not found` (from `resolveBackingApplyTarget`, `database-materialized-views-apply.ts:38`). Verified two ways: (a) the reported case — re-add the schema, re-declare a chain `Entity → EntityTag → TagCount`; filling the new `EntityTag` (or writing `Entity`) fires the stale plan; (b) worse, simpler — `aux.M maintained as select … from main.S`, `removeSchema('aux')`, then **every** `insert into main.S` fails, with no re-declaration involved.
- **Arm 2 — maintained tables elsewhere reading the removed schema stay live.** `main.M maintained as select … from aux.S`, `removeSchema('aux')`: `db.isMaintenanceLive('main','M')` stays `true`. A `drop table aux.S` would have marked it stale (the `table_removed` arm of the listener). If `aux` is re-attached over a store with different contents or shape, writes to the new `aux.S` run the old plan and `M` claims to be up to date. Verified that it stays live; the downstream wrong-result was not run.
- **Arm 3 (same site, not reproduced) — derived-row validators.** A maintained table's CHECK/FK validator whose `dependencyTables` names a table of the removed schema is not rebuilt (the listener's `rebuildConstraintValidatorsFor` path). On a source drop it would be rebuilt into a poisoned / absent-parent validator. Cheap to cover in the same pass.

## Fix

Release in `removeSchema`, directly, like the FK caches already are — not by making `removeSchema` fire `table_removed` events (other listeners and consumers treat DETACH as event-free; firing would e.g. make store catalogs delete persisted entries).

Add one manager method (name suggestion `releaseSchema(schemaName, tableNames)`) reached through an `@internal` `Database` passthrough, and call it from `removeSchema` **before** `schema.clearTables()` (so the schema's table names are still enumerable) or with the names captured first:

1. Release every `rowTime` key whose schema part is the removed schema (iterate `rowTime` keys — `mvKey` is `` `${schema}.${name}`.toLowerCase() `` — or the schema's maintained tables; `releaseRowTime` also cleans `rowTimeBySource`).
2. For every remaining maintained table (`schemaManager.getAllMaintainedTables()`, after the removed schema's own are gone — run this step after the schema is deleted from `schemas`, or skip its own) whose `derivation.sourceTables` or `derivation.sourceViews` contains an entry in the removed schema: `markMaterializedViewStale(mv, 'source schema … removed')`. This mirrors the `table_removed` arm; the stale marking also emits the backing invalidation that cascades down MV-over-MV chains.
3. For each removed table key, `rebuildConstraintValidatorsFor(key, false)` (arm 3).

Ordering inside `removeSchema` needs care: step 1 can run before clearing; steps 2–3 consult the live catalog and should run after the schema is removed from `schemas` so a rebuilt validator sees the parent as absent. Simplest: capture the removed schema's table keys, do the existing clearing + `schemas.delete`, then call the manager method with the schema name and captured keys.

`Database.unregisterMaterializedView` can stay `@internal` — SiteCAD's workaround becomes unnecessary but harmless.

## Test

`packages/quereus/test/schema/remove-schema-maintenance.spec.ts` is already written and currently fails (both cases):

- chain `aux.EntityTag` (from `main.Entity`) → `aux.TagCount`; `removeSchema('aux')`; plans released; `insert into main.Entity` succeeds; re-add `aux`, re-declare the chain in a fresh `MemoryTableModule` instance (`using store2` — the memory module keeps its own tables across a detach, so the same names in the default module would collide at the module level, which is unrelated to this bug); more inserts; `TagCount` equals the full-rebuild query.
- `main.M` over `aux.S`; `removeSchema('aux')`; `isMaintenanceLive('main','M')` is `false`.

Don't add a separate arm-3 test unless it falls out trivially.

## Review notes

- Other schema-event listeners hold per-table state too (`watcherManager`, `autoAnalyzeManager`, `cardinalityFeedbackManager`, `assertionEvaluator`) and also miss DETACH. Not shown to fail; only the MV plans run actively on writes. If one is found to misbehave, the general fix is a `schema_removed` change event every listener handles, instead of per-cache direct resets — record that as a `NOTE:` at `removeSchema` rather than filing it.

## TODO

- Add the manager method (arms 1–3) and the `@internal` `Database` passthrough.
- Call it from `SchemaManager.removeSchema`, extending the existing "DETACH fires no change event" comment.
- Make `test/schema/remove-schema-maintenance.spec.ts` pass; run `yarn workspace @quereus/quereus test` and `yarn lint` in `packages/quereus`.
- Docs: `docs/schema.md` `removeSchema` row (releases maintenance plans, marks cross-schema dependents stale); a sentence in `docs/materialized-views.md` where staleness on source drop is described, saying schema removal counts as dropping each of its tables for dependents.
