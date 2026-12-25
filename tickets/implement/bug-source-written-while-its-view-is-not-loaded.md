description: If a stored table is changed while a materialized view over it is not loaded in the program, the next session does not notice and serves the view's old rows.
prereq:
architecture: docs/mv-backing-host.md#the-record-of-stale-views
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # the record of stale views, createCoordinator, rehydrateCatalog, dispatchSchemaChange
  - packages/quereus-store/src/common/store-module-catalog.ts       # loadCatalogEntries, loadMaterializedViewNames, tableCatalogEntry (private today)
  - packages/quereus-store/src/common/store-module.ts               # create, tearDownTableStorage, getBackingHost
  - packages/quereus-store/src/common/store-module-alter.ts         # alterTable
  - packages/quereus-store/src/common/store-module-rename.ts        # renameTable
  - packages/quereus-store/src/common/store-table.ts                # applyExternalRowChanges
  - packages/quereus-store/src/common/store-table-base.ts           # StoreTableModule: the interface a table uses to call its module
  - packages/quereus-store/src/common/backing-host.ts               # replaceContents
  - packages/quereus-store/src/common/transaction.ts                # TransactionCallbacks.beforeWrite, getPendingOpsForStore
  - packages/quereus/src/schema/manager.ts                          # tryAdoptPreExistingBacking
  - packages/quereus/src/schema/rename/table-rename.ts              # collectTableRefsInAst
  - packages/quereus/src/index.ts                                   # exports
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - docs/mv-backing-host.md
difficulty: medium
repro: verified
severity: wrong-result
likelihood: unusual
----
# Writes to a source go unrecorded while a stored view over it is not loaded

`StoreModule` keeps a record of materialized views whose stored rows may lack source changes. `rehydrateCatalog` adopts the stored rows of any view that is not on the record, without recomputing them. A name enters the record from flags on the view in the running database. A view that is in the persisted catalog but not in the running database (an *unloaded* view) has no flags, and nothing maintains it, so a change to its source leaves no trace.

A stored view that nothing maintained while its source changed must be recomputed by the next session that loads it. A session that leaves the sources alone should not cost a view its stored rows.

## Reproduced (2026-12-24, at 777d5114f)

In-memory providers as in `mv-rehydrate-adopt.spec.ts`. Every row serves old rows after a reopen that reports no errors, on an atomic provider after a crash or `closeAll()`, and on a non-atomic one after `closeAll()`. After a crash, a non-atomic provider recomputes everything and is correct. Results are the same with and without the isolation wrapper.

"Declared again" means a new session that does not call `rehydrateCatalog` and runs `create table if not exists src (…) using store`, which opens the stored rows. "Detached" means `db.schemaManager.removeSchema('s')` for a view `s.mv` over `main.src`.

| Setup | Change |
| --- | --- |
| declared again | `insert into src` |
| declared again | `insert into src`, where the view reads `src` through two plain views, or inside a `with` clause |
| declared again | `getTableForExternalWrite(…).applyExternalRowChanges(…)`, which bypasses the transaction coordinator |
| declared again | `drop table src`, then create it empty |
| declared again | rename `src` away and another table to `src` |
| declared again | `alter column v set collate nocase`, where the view only filters on `v` |
| declared again with a different collation on `v` | none |
| declared again | `create materialized view up` with a new body, where the unloaded view reads `up` |
| `create table if not exists mv (…)`, the view's own stored table | `delete from mv` |
| declared again | `begin; insert into src`, `rehydrateCatalog`, `commit` |
| detached | `insert into src` |
| detached | `insert into src`, then `addSchema('s')` and `rehydrateCatalog` in the same session |
| detached | `insert into src`, where `s.mv` reads a loaded view over `src` |
| detached | drop a plain view that `s.mv` reads and create it with another body |

## Design

Before a change to a stored table or a plain view takes effect, put every unloaded view that reads it on the record, and on an atomic provider wait until the durable set holds the name. The names then leave by the existing rules, because loading the view recomputes it.

This was prototyped as a subclass of `StoreModule` in a throwaway spec. It corrected every row above on both providers, with and without the wrapper, and views whose sources were left alone were still adopted. The prototype was not run against the existing test suite.

### Which views read a table

Compute, from the persisted catalog, a map from each stored view to the names it depends on:

- Parse the view's DDL and collect the tables its body names with the engine's `collectTableRefsInAst`, which already handles `with` names that shadow a table. It has to be exported from `packages/quereus/src/index.ts`. The body is `stmt.maintained.select` for the `create table … maintained as` form that is persisted, and `stmt.select` for the `create materialized view` form.
- Compare **unqualified** lowercased names: pass a resolver that returns the bare name. The schemas an unqualified name would resolve through may not be loaded, so planner-exact resolution is not available. A table of the same name in another schema costs one needless recompute.
- Follow persisted plain views by name into their bodies, and keep the view names themselves in the set, so that redefining one is a match.
- Include the view's own name, for writes to its own stored table.
- If a definition does not parse, or it names something that is not in the persisted catalog (a lens view, for example), treat the view as reading everything.

Do not follow materialized views. A view over another view reads that view's stored table, and changes to that table are caught in the same way.

This is a pure function from catalog entries to the map. Put it in its own file; `store-module-schema-sync.ts` is already 760 lines (`wc -l`).

Build the map once, on first need, as a `persistQueue` task, and keep it. `rehydrateCatalog` has already read the entries and can supply it, which saves an ordinary session the scan. Discard it when a fresh `Database` is subscribed and on `schema_removed`, `view_added`, `view_modified` and `view_removed`. An event that arrives while the map is being built must discard that result too. The map may list loaded views: skip, at the time of use, any name for which the database holds a maintained table or that is already on the record.

### Where it is called

| Change | Site |
| --- | --- |
| Rows written through the coordinator | the `beforeWrite` callback in `createCoordinator`, before the existing wait on `persistQueue`. The changed tables are those in `this.tables` whose handle in `this.stores` has pending operations. A rolled-back transaction never gets here, so it costs nothing. |
| `applyExternalRowChanges` | before its first write, through `StoreTableModule` |
| `StoreBackingHost.replaceContents` | before its write. It does not go through the coordinator. |
| `alterTable` | before the arm runs, for the arms that can change rows or values, not the constraint arms |
| `renameTable` | before the move, with both names |
| `tearDownTableStorage` | at the start. It serves drops and `reclaimDetachedTable`. |
| `create` | when the catalog already holds an entry for the table and its DDL differs from the new one |
| `view_removed`, `lens_view_removed`, `lens_view_replaced` | in `dispatchSchemaChange`, queued ahead of the removal of the view's entry. The engine marks loaded views stale on the same three events. |

`StoreTable.update` also has branches that write directly to the store when no transaction is open. Check whether they can be reached, and cover them if so.

The call must first run `ensureStaleMvRecordSeeded()`, which also deletes the clean-shutdown marker before anything changes. It awaits `persistQueue`, so it must never run inside a `persistQueue` task. The event arm needs a variant that adds the names without waiting.

### It must stay active during `rehydrateCatalog`

When only `src` is written, a view over a view is not named, because its upstream's recompute forces its own. That recompute happens later in the same rehydrate. By then the upstream's name may have left the durable set, and a crash in between leaves the dependent with old rows and nothing on the record.

This was tested by replaying a crash after each write of a rehydrate, with `a1` over `src`, `c2` over `a1`, `d4` over `c2`, and an unrelated stale view `b3`. With the calls disabled during the rehydrate, 6 of 25 stopping points served old rows from `c2` and `d4`. With them active, none of 27 did: dropping `a1`'s stored table names `c2` first.

### Rehydrating inside an open transaction

Under the isolation wrapper the pending rows are in the wrapper's overlay, so the store cannot see them at `rehydrateCatalog`, and by the commit the view is loaded and skipped. The engine can see them. Adopting on `create` already refuses when `db._transactionWroteTable` is true for a source or for the table itself (`backingVouchesForRows` in `runtime/emit/materialized-view-helpers.ts`). Add the same check to `tryAdoptPreExistingBacking`. The prototype used `_transactionWroteTable` from the store's side and that corrected both compositions; the check in the engine itself has not been tried.

## Limits to record

- A write to the durable set that fails is only logged, as today. `bug-store-change-cut-short-is-trusted-at-reopen` covers that.
- If the catalog cannot be read while the map is being built, the commit fails, per the `beforeWrite` contract.
- `NOTE:` for the commit path: while any view is unloaded and not on the record, each commit checks every open table for pending operations. With everything loaded, skip that work.

## TODO

- Export `collectTableRefsInAst` from `@quereus/quereus`. Rebuild the engine before running the store tests, which load its `dist`.
- Write the function from catalog entries to the names each view reads.
- Add the map, its invalidation and the naming function to `StoreModuleSchemaSync`, and call it from the sites above.
- Add the open-transaction check to `tryAdoptPreExistingBacking`.
- Add tests to `mv-rehydrate-adopt.spec.ts`: one table-driven case per kind of change above, on an atomic provider after a crash; the two original cases (declared again, detached) also on a non-atomic provider after `closeAll()`; the open-transaction case also under the isolation wrapper. Show with the sentinel row that a view is still adopted after a write to an unrelated table, a rolled-back write, and a declaration with no write.
- Extend `a crash after any write of a rehydrate leaves every MV correct at the next open` with the `a1`, `b3`, `c2`, `d4` arrangement, where the views were unloaded when the sources were written.
- Update `docs/mv-backing-host.md`: how a name enters the record, the order of the durable writes, and the section on a session that has not rehydrated. Update the rule list in the doc comment of `updateStaleMvRecord` to match.
- Run the build, `yarn test`, and `yarn test:store` after building the store package.
