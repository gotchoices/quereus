description: If a stored table was changed while a materialized view over it was not loaded in the program, the next session served the view's old rows; the store now notes such views before the change so that the next session recomputes them.
prereq:
architecture: docs/mv-backing-host.md#the-record-of-stale-views
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # nameUnloadedReaders, nameReadersOfPendingWrites, nameReadersOfPlainView, writeStaleMvNames, recordMvRefill, rehydrateCatalog, dispatchSchemaChange
  - packages/quereus-store/src/common/stored-view-reads.ts          # new: which names each stored view reads, from the catalog alone
  - packages/quereus-store/src/common/store-module-catalog.ts       # holdsTableDefinition, holdsViewDefinition, readCatalogDDL
  - packages/quereus-store/src/common/key-builder.ts                # parseViewCatalogKey, parseTableCatalogKey
  - packages/quereus-store/src/common/store-module.ts               # create, tearDownTableStorage, closeAll
  - packages/quereus-store/src/common/store-module-alter.ts         # canChangeViewRows, alterTable
  - packages/quereus-store/src/common/store-module-rename.ts        # renameTable
  - packages/quereus-store/src/common/store-table-base.ts           # StoreTableModule.nameUnloadedReaders, beforeDirectWrite
  - packages/quereus-store/src/common/store-table.ts                # update, applyExternalRowChanges
  - packages/quereus-store/src/common/backing-host.ts               # replaceContents
  - packages/quereus/src/schema/manager.ts                          # tryAdoptPreExistingBacking, importMaterializedView
  - packages/quereus/src/index.ts                                   # exports collectTableRefsInAst
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - packages/quereus-store/test/stored-view-reads.spec.ts           # new
  - docs/mv-backing-host.md                                         # § A view that is not loaded (new), § The record of stale views, § Order of the durable writes, gate 4
  - docs/invariants.md                                              # MV-024
  - docs/store.md                                                   # package file list
difficulty: medium
----
# Writes to a source are now recorded while a stored view over it is not loaded

`StoreModule` keeps a record of the materialized views whose stored rows may lack source changes, and `rehydrateCatalog` adopts the stored rows of every view that is not on it. A view that is in the persisted catalog but not loaded (the session has not rehydrated, its schema was detached, or its import failed) could not get onto that record, so a change to its source left no trace.

Now, before a stored table or a plain view changes, every unloaded view that may read it goes on the record. On an atomic provider the change waits until the durable set holds the name. A view whose sources were left alone is still adopted. A rehydrate inside an open transaction no longer adopts a view when that transaction wrote to one of its sources, and it keeps the name of a view it recomputed until the coordinator's next commit. `docs/mv-backing-host.md` § A view that is not loaded has the rules, the table of call sites and the known limits.

## Review findings

**Checked:** the implement diff before its summary; every write in the store package that reaches a data store, against the table of call sites (row rewrites in `alter table`, `replaceContents`, `applyExternalRowChanges`, conflict eviction inside `update`, drop, rename, index builds); every place that queues work on `persistQueue`, for a task that would wait for itself; the order of queued writes of the durable set when several events and a commit overlap; when the cached reading of the catalog is discarded; how names are compared, including names that contain a dot; the engine's new checks at import; cost in a session where every view is loaded; source hygiene, tests and docs. Temporary cases reopened the store from a copy taken after every write, for rehydrates inside a transaction with a second view, a schema change, an index or a new view following. They were removed afterwards.

**Found, added to an existing ticket**

- **Behind the isolation wrapper, a recomputed view's name can leave the record before the transaction ends.** The name is released at the store coordinator's next commit, and recomputing a view can itself cause one in the middle of the transaction. A crash after that leaves the view with rows its source never got, and nothing on the record. Reproduced with two views over one source, one of them in a schema that is detached and attached again inside the transaction. A rollback without a crash is handled. The cause is the early coordinator commit that `bug-ddl-inside-a-transaction-leaves-views-ahead-of-their-source` (backlog) is about, and its proposed fix covers this too, so it is added there with the steps. The store cannot tell such a commit from the final one through the engine's published types. `docs/mv-backing-host.md` now states the limit.

**Found and fixed here**

- The arm for `lens_view_replaced` and `lens_view_removed` had no test. One test now redeploys a lens and expects the detached view that reads it on the durable set. It fails without the arm. It covers a replaced lens view; the removed one shares the same line of code.
- The file list in `docs/store.md` did not have `stored-view-reads.ts`.

**Tripwires:** two from the implementation, both already at their sites. Each commit asks the coordinator about every open table while a stored view is not loaded (`NOTE:` at `nameReadersOfPendingWrites`). A `persistQueue` task must never call `nameUnloadedReaders` (its doc comment, and the `NOTE:` at `persistAwaitingMvsFirst`); none does today. No new ones.

**Left as they are**

- A durable set that cannot be written is logged and the change goes ahead. `bug-store-change-cut-short-is-trusted-at-reopen` (backlog) owns this.
- The two missed lens cases, and the recompute that every lens deploy costs an unloaded reader, are documented limits. The first two need a detached or unloaded view over a lens; the third gives correct rows.
- No test isolates `beforeDirectWrite` in `update` or `replaceContents`, or the added wait in `closeAll`. They are one-line calls to a tested method, and no SQL was found that reaches the `update` branch.
- `store-module-schema-sync.ts` is 943 lines (`wc -l`). The record of stale views could become a layer of its own if the file grows further. No ticket filed.

**No findings:** type safety; resource cleanup (nothing new is registered or left open); performance (`93.4-view-mutation.sqllogic` in store mode takes 13 s with the naming calls and 14 s with them disabled).

## Validation

- `@quereus/store` 2,102 passing. Engine 11,518 passing. All other workspaces pass, including isolation 489, sync 879, LevelDB 89, IndexedDB 179 and sync-coordinator 141. Build, `yarn lint`, `yarn typecheck` and `yarn docs:check` pass.
- `yarn test:store`: 4,199 passing, 1 failing. `93.4-view-mutation.sqllogic` exceeded its 30 s limit while `yarn test` ran beside it, and the run was not repeated in full. The file passed alone each time (13 to 22 s). This timeout is known and tracked by `debt-view-mutation-logic-file-outgrew-its-time-limit`.
- The single `yarn test` command did not finish within the time allowed here, so its parts were run separately.
- "Crash" means reopening a copy of in-memory stores. No real storage backend was crashed.
