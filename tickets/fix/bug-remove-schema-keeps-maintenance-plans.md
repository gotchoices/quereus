description: SchemaManager.removeSchema clears a schema's tables but leaves the row-time maintenance plans of its maintained tables registered, so re-declaring a chain of maintained tables in that schema fails with "backing table … not found".
architecture: docs/materialized-views.md
files: packages/quereus/src/schema/manager.ts (`removeSchema`), packages/quereus/src/core/database.ts (`unregisterMaterializedView`, `@internal`), the MaterializedViewManager's `rowTime` / `rowTimeBySource`
repro: reported
----

# `removeSchema` keeps the removed maintained tables' maintenance plans

Reported from SiteCAD (its ticket `quereus-remove-schema-keeps-maintenance-plans`). Found on 5.10.0; `removeSchema` is unchanged in 6.0.0.

## What happens

SiteCAD keeps one `Database` alive and re-applies a schema's declaration over another store by evicting the namespace with `schemaManager.removeSchema(name)`. `removeSchema` clears functions, tables, views, assertions and lens slots and fires no change event, so the row-time plans for the removed maintained tables stay registered.

With one maintained table that is harmless: re-declaring it registers a fresh plan under the same key. With a chain — `TagCount` maintained from `EntityTag`, maintained from `Entity` — the next apply re-creates and fills `EntityTag`, the stale `TagCount` plan runs from that fill, and `buildAggregateResidualPlan` throws `Internal error: backing table 'TagCount' for materialized view 'TagCount' not found`.

SiteCAD works around it by calling the `@internal` `Database.unregisterMaterializedView(schema, name)` for each maintained table before `removeSchema`.

## Expected

`removeSchema` releases the row-time plans of every maintained table it removes (and of any maintained table elsewhere whose plan names it as a source, if that case exists). Alternatively make `unregisterMaterializedView` public, but releasing in `removeSchema` is the fix that makes detach safe for every caller.

## Test

Attach a schema, declare a two-link maintained chain, fill it, `removeSchema`, re-declare and fill the same chain: no error, and the chain matches a full rebuild.
