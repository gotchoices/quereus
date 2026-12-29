description: After closing and reopening a stored database, a table maintained from a query silently loses its CHECK, UNIQUE and foreign key rules and its indexes. Keep them, and repair once the databases that earlier versions have already opened.
architecture: docs/mv-constraints.md
files:
  - packages/quereus/src/schema/manager.ts                               # importMaterializedView, tryAdoptPreExistingBacking, ImportCatalogOptions
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts       # adoptMaterializedView, buildBackingTableSchema, materializeView
  - packages/quereus/src/runtime/emit/materialized-view.ts               # refreshMaintainedTable
  - packages/quereus/src/core/database.ts                                # refreshAllMaterializedViews: the per-view transaction scope to share
  - packages/quereus-store/src/common/store-module-schema-sync.ts        # rehydrateCatalog, seedStaleMvRecord
  - packages/quereus-store/src/common/store-module-index.ts              # rebuildSecondaryIndexes
  - packages/quereus-store/src/common/store-module-index-build.ts        # validateUniqueOverExistingRows, effectiveDdlRows
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - docs/mv-backing-host.md
  - docs/view-persistence.md
difficulty: hard
repro: verified
severity: corruption
likelihood: normal-use
----
# Keep a maintained table's declared rules and indexes when its database is reopened

A maintained table hosted in the store has two catalog entries. `main.mt` holds its `create table` text with every constraint, plus its `create index` lines. The view entry (`\0mview\0main.mt`) holds the `create table … maintained as` text. `rehydrateCatalog` loads the first in phase 1 as a plain table, with its rules and indexes, and the second in phase 3. Phase 3 then discards what phase 1 loaded:

- **Adopt** (`adoptMaterializedView`) replaces the registered table with the output of `buildBackingTableSchema`, which has only columns and a key.
- **Refill** drops the table and creates it again through `materializeView`, from the same reduced schema.

Reproduced on 2026-12-28 at commit 0ce7277da, wrapped in `IsolationModule` and bare, on atomic and non-atomic providers; tag v6.4.0 behaves the same.

```sql
create table src (id integer primary key, v integer) using store;
insert into src values (1, 1), (2, 2);
create table mt (id integer primary key, v integer, constraint ck check (v > 0), constraint uq unique (v))
  using store maintained as select id, v from src;
create index mt_v on mt (v);
-- StoreModule.closeAll(), reopen, rehydrateCatalog
insert into src values (3, -5);   -- accepted; it must be refused by ck
```

## Design

The approach below was built in a scratch copy and tried in all four configurations. The engine, store and isolation suites passed with it, apart from the points under *Edge cases*.

**`main.mt` is the authority for rules and indexes.** The two entries can disagree: `alter table mt add constraint` rewrites only `main.mt`. Take the constraints and indexes from the table phase 1 loaded, never from the view entry.

**Adopt.** Register the loaded record and replace only what the query determines: the columns (keeping each loaded column's `defaultValue`), `columnIndexMap`, `primaryKeyDefinition`, `vtabArgs` and `tags`. `revertAdoptedDerivation` then keeps the rules without further change.

**Refill, when the loaded table has any constraint or index.** Do not drop it. Attach the derivation to the loaded record marked stale, and run `refreshMaintainedTable` in its own implicit transaction, the way `refreshAllMaterializedViews` runs each view. Extract that scope into one internal `Database` method and use it in both places. The refresh writes the difference, keeps the index stores in step, checks CHECK and foreign keys over all rows and UNIQUE over the rows it writes, and handles a changed shape in place. If it fails, roll back, unregister the derivation and put the loaded plain record back.

**Refill, when it has none.** Keep today's drop and refill. A view without rules loses nothing by it, and it covers shapes that cannot be reached in place.

**The store's live table needs the indexes before phase 3.** The loop at the end of `rehydrateCatalog` that gives each `StoreTable` its registered schema must also run between phases 1 and 3, with the same per-table error handling and eviction. Without this the refill writes rows but no index entries, and a lookup through the index misses them.

**UNIQUE over rows the refill leaves alone.** The refresh compares only rows it writes, so a duplicate pair already stored and still produced by the query passes. Add an option to `ImportCatalogOptions`, awaited after the refresh and before its commit. The store implements it with `validateUniqueOverExistingRows` over `effectiveDdlRows`, for every UNIQUE constraint. Raise the error in the wording `docs/mv-constraints.md` gives for maintained tables. Run it on every in-place refill, not only during the repair below, so a database that failed once cannot pass on the next open.

**Repair databases opened by earlier versions.** They can hold rows that break the rules, and index stores that stopped being updated. With the changes above alone, those index stores would be read again: in the trial, a query for `v = 3` returned nothing although the row existed. So this repair is part of the same ticket.

- Keep a meta catalog key recording that maintained tables in this database have been loaded with their rules.
- When `rehydrateCatalog` does not find it, then for each view entry whose loaded table has a constraint or index: put the name on the record of stale views durably (`recordMvRefill`), which withholds adoption, and rebuild all of its index stores, hidden `_uc_*` ones included, with `rebuildSecondaryIndexes` and the duplicate check off.
- Write the key at the end of `rehydrateCatalog`, whether or not every table imported: a table that failed stays on the record of stale views and is refilled and checked again next time.
- Write it also when `seedStaleMvRecord` finds a catalog without entries, so new databases never do the repair.

**A rule the stored rows break** is reported in `RehydrationResult.errors`, naming the constraint and the table, as `refresh` and `create` already fail. The table stays readable as a plain table with its old rows, and the saved entries are untouched. Once the source is corrected, the next open maintains it again.

Tradeoff: a database that opens today without errors can report one after this change. The alternative is to go on serving rows that break a declared rule while the planner treats that rule as proven.

## Edge cases & interactions

- **Shape changed and the table has rules.** `refreshMaintainedTable` refuses some changes (a column added in the middle, a changed key). Report that error and keep the table, as a live `refresh` does. By inspection.
- **Views without rules or indexes.** Their path must not change. `mv-rehydrate-adopt.spec.ts`, "a GENUINE collation divergence still fails the shape gate and refills", fails if they take the in-place path.
- **An index whose collation is not registered on this connection.** The new reconcile must evict only that table. Covered by `custom-collation.spec.ts` and `index-column-collation.spec.ts`.
- **One maintained table reading another, or with a foreign key to another.** A check can fail in one round because the other table is not refilled yet. The existing retry handles it as long as at least one entry succeeds in the round. Check that the error recorded is the last one.
- **`rehydrateCatalog` inside an open transaction.** The refilled rows are now pending with that transaction instead of committed at once. `recordMvRefill` already keeps the name until the commit, and the refresh marks the view stale if it is undone. By inspection.
- **Locking.** The refresh takes the execution mutex, which import does not do today. Nothing in the repository calls `importCatalog` from inside a statement; say in its doc comment that it must not be.
- **Crash during the repair or a refill.** The name is durable first and the table is never dropped, so the next open repeats the work. By inspection.
- **`pragma foreign_keys` off at the open.** `refreshMaintainedTable` marks the unchecked keys unverified, as elsewhere.
- **Rules already lost from `main.mt`.** An affected version may have rewritten that entry from the reduced table. Nothing can tell that from a dropped constraint, so it cannot be repaired. State it in the release notes.
- **Data written by an older version after the repair.** The key is already present, so the repair does not run again. Accepted; add a `NOTE:` where the key is read.
- **Existing adopt tests on tables that declare rules** may see one refill because their database has no key. Prefer giving the fixture the key over weakening the assertion.

## Tests

- The reproduction above, for CHECK, UNIQUE, a foreign key and an index lookup, after an adopt and after a refill.
- A database without the meta key whose stored rows contain a duplicate and whose index store lacks a row: the open reports the duplicate, and after the source is corrected the next open maintains the table and finds the row through the index.

## TODO

- Change the adopt path to keep the loaded record.
- Extract the per-view transaction scope and use it for the in-place refill.
- Reconcile the live tables before phase 3.
- Add the UNIQUE check option and its store implementation.
- Add the meta key and the one-time repair.
- Add the two tests.
- Update `docs/mv-backing-host.md` (the refill no longer always drops the table; the repair), `docs/mv-constraints.md` (which paths validate) and `docs/view-persistence.md` (which entry is the authority).
