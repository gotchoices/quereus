description: Dropping a column now saves the rows, indexes and table definition in a single write where the storage allows it, so stopping halfway can no longer shift values into the wrong columns. Tables already damaged this way refuse the change instead of losing more data.
architecture: docs/store-catalog-persistence.md
files:
  - packages/quereus-store/src/common/store-module-alter.ts        # alterDropColumn, writeDroppedColumn
  - packages/quereus-store/src/common/store-table.ts               # migratedEntries (layout + guard), migrateRows
  - packages/quereus-store/src/common/store-module-index.ts        # queueIndexRebuild, rebuildSecondaryIndexes
  - packages/quereus-store/src/common/store-module-index-build.ts  # IndexEntryTarget, IndexStoreWriter, buildIndexEntries
  - packages/quereus-store/src/common/store-module-catalog.ts      # tableCatalogEntry, encodeCatalogDDL
  - packages/quereus-store/src/common/kv-store.ts                  # NOTE on abandoned batches
  - packages/quereus-store/test/interrupted-column-change.spec.ts
  - packages/quereus-store/README.md
  - docs/store-catalog-persistence.md                              # "Dropping a column"
  - docs/store.md                                                  # "Schema Migration"
----
# Drop a column in one atomic write

`alter table … drop column` used to write the rows, the narrowed indexes (those that lose one column and keep others) and the table's catalog entry separately. A stop in between left rows in the new layout under the old definition, and running the statement again destroyed another column.

- **On a provider with `beginAtomicBatch`** (LevelDB, IndexedDB) all three are one batch, `StoreModuleAlter.writeDroppedColumn`. The connected table takes the new schema only after the write, so a failed write leaves it usable.
- **On every provider** `StoreTable.migratedEntries`, the row pass of `add column` and `drop column`, refuses a stored row with fewer values than the table has columns. It throws `CORRUPT` before anything is written. Longer rows, which an interrupted `add column` leaves, are accepted.
- **On other providers** the order of writes is unchanged, so an interrupted drop leaves the table intact but unusable. `bug-drop-column-run-again-after-a-crash-destroys-another-column` finishes such a drop at the next open.

The design is in `docs/store-catalog-persistence.md` § Dropping a column.

## Review findings

**Fixed in this pass**

- *Wrong documentation.* `docs/store.md` § Schema Migration said that existing rows are never rewritten and that rows missing a column are filled in on read. The opposite is true, and a short row is now refused. Rewritten.
- *Comments.* The `NOTE:` on abandoned batches in `kv-store.ts` named only the refused damaged table; any failure before the write abandons the batch. `beginWriteBatch` in `transaction.ts` did not list `drop column` as a user. The header of `stream-index-build.spec.ts` still credited `buildIndexEntries` with the batching that `IndexStoreWriter` now does.
- *Memory limit.* The code points to `debt-store-atomic-batch-bounded-memory` for the size of the batch, but that ticket did not mention this case, which also holds index entries. Added there; no new ticket.

**Checked by reading, nothing to change**

- *Could the guard refuse a healthy table?* Sync builds new rows at full width and updates from the stored row. The eager row rewrite arrived in the same commit as the store's `alterTable`, before v1.2.0, so no older release added a column without rewriting the rows.
- *The atomic batch on both providers.* The catalog, data and index stores share one database in each. Deletes are queued before puts for each index and are applied in order. IndexedDB clears the read cache of every store it wrote, the catalog included.
- *Failure paths.* An error while the batch is built clears it and is rethrown. The removed indexes' stores are deleted only after the write.
- *The fallback when `beginAtomicBatch` returns `undefined`* would keep the old window. LevelDB returns it only before its root is open, and `writeDroppedColumn` opens the data store first.
- *Refactoring of the index build.* `createIndex` and `rebuildSecondaryIndexes` still write in limited batches with a final write.
- *The refusal comes after the implicit commit* of the enclosing transaction. That is the documented behaviour of `ddlCommitPendingOps`.

**Tests from the implement stage.** All four kept: they compare stored bytes and rows after a stop at each write, not calls. None added, because no defect in behaviour was found.

**Major findings:** none, so no new tickets. Other interrupted schema changes, and an index store left behind after the batch, are already in `bug-store-change-cut-short-is-trusted-at-reopen`.

**Tripwires:** none new. The existing `NOTE:` in `kv-store.ts` covers the missing `close()` on `AtomicBatch`.

**Validation**

- Passing: store 2121, isolation 491, LevelDB 89, IndexedDB 179, sync 879, engine 11528 in memory mode and 11521 in store mode (LevelDB); store typecheck, engine lint, `docs:check`. The isolation, LevelDB, IndexedDB and sync suites ran before this pass's edits, which changed only comments and documentation.
- Not run: the strict-mode engine runs, because `packages/quereus` is unchanged, and the other packages' suites, which passed in the implement stage. The killed-process reproduction on real LevelDB was not repeated; the interruption is covered only by the in-memory test.
