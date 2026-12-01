description: Store-backed maintained tables (tables kept up to date automatically from a query) now keep their indexes current on every automatic write, so a query that uses one of their indexes no longer misses rows. Review the change and its tests.
architecture: docs/store.md#secondary-indexes
files:
  - packages/quereus-store/src/common/write-sink.ts (new: `IndexWriteSink`, `DIRECT_INDEX_SINK`, `PerStoreBatch`)
  - packages/quereus-store/src/common/transaction.ts (`indexSink`, `beginWriteBatch`; commit now uses `beginWriteBatch`)
  - packages/quereus-store/src/common/store-table-constraints.ts (`updateSecondaryIndexes` takes a sink; new `indexSinkFor`, `hasSecondaryIndexes`, `maintainIndexesForChange`; NOTE on `enforceSecondaryUniqueForMaintenance`)
  - packages/quereus-store/src/common/store-table.ts (DML callers pass `indexSinkFor(inTransaction)`; `applyExternalRowChanges` uses `maintainIndexesForChange` + `DIRECT_INDEX_SINK`)
  - packages/quereus-store/src/common/backing-host.ts (`applyMaintenance` index loop; `replaceContents` split into `replaceByStreaming` / `replaceByDiff`; module header)
  - packages/quereus-store/src/common/store-module.ts (`retireBackingForAttach` override removed)
  - packages/quereus-store/src/common/store-table-base.ts (comment only)
  - packages/quereus/src/vtab/module.ts (comment only, `retireBackingForAttach` doc)
  - packages/quereus-store/test/backing-host.spec.ts (new spec)
  - packages/quereus-store/test/mv-store-backing.spec.ts (reproduction trimmed; detach spec retitled)
  - docs/store.md, docs/materialized-views.md, docs/mv-constraints.md
----
# Review: store maintained tables maintain their secondary index stores

## What was wrong

A store table keeps one data store plus one index store per secondary index: each `create index`, and a hidden `_uc_<cols>` index behind each UNIQUE declared in the table definition. Ordinary DML keeps them all in step. A maintained table (`create table … using store maintained as select …`, or a `create materialized view … using store` backing) is written by `StoreBackingHost` instead of DML, and every host write path wrote the data store only. So `select … where k = ?` served by an index on a maintained table silently missed rows written by the derivation, and the hidden `_uc_*` stores were empty. A detach-time rebuild (`StoreModule.retireBackingForAttach`) papered over this for `drop maintained` only.

## What changed

**One shared per-row seam.** `StoreTableConstraints.updateSecondaryIndexes` now takes an `IndexWriteSink` (store-addressed `put` / `delete`) instead of an `inTransaction` boolean. It still produces every index entry (materialized set, partial predicates on both halves, per-column collations and transforms, data-key value). Sinks:
- `coordinator.indexSink` — queue into the open transaction (DML in a transaction; `applyMaintenance`).
- `DIRECT_INDEX_SINK` — write each store at once (DML outside a transaction; external writes).
- any `AtomicBatch` — `replaceContents`. `AtomicBatch` conforms structurally.

DML picks its sink through `indexSinkFor(inTransaction)`, which reproduces the old `inTransaction && this.coordinator` branch exactly. The new public `maintainIndexesForChange(change, sink)` maps a `BackingRowChange` to `(oldRow, newRow, oldPk, newPk)`, taking each side's PK from its own row, and returns at once when the materialized index set is empty, so MV-sugar backings pay one length check per change. `applyExternalRowChanges` now uses it too (same keys and values as before: the old-side PK is collation-equal to the new one, so the encoded bytes are identical).

**`applyMaintenance`.** After the op loop and before `enforceSecondaryUniqueForMaintenance`, every realized change runs through the seam with the coordinator sink, in order. A UNIQUE violation aborts the statement, and these index ops roll back with the data ops.

**`replaceContents`** (create-fill; refresh/reconcile goes through `applyMaintenance`'s `replace-all`):
- Neither replicating nor indexed: `replaceByStreaming`, the old streaming data-store batch, unchanged.
- Replicating **or** indexed: `replaceByDiff`, the old replicating diff path, renamed. Data ops and the index ops each delta owes go into **one** batch from the new `TransactionCoordinator.beginWriteBatch()`. That is the provider's `AtomicBatch` when it has a shared commit domain (LevelDB, IndexedDB), so data and indexes land atomically there. Otherwise it is the new `PerStoreBatch`, which writes the data store first and then each index store. Events are still published only when `replicates`.
- This differs from the ticket's plan (separate per-index batches written after the data batch). Using the coordinator's batch closes the crash window on atomic providers. On non-atomic providers the exposure is the same one the coordinator's own commit already has (NOTE at the site).
- `TransactionCoordinator.commit` now uses `beginWriteBatch()` too. `PerStoreBatch` replaced its inline per-store fallback loop. Behaviour is the same: stores are written in first-touched order, which is the same order as before.

**Detach.** `StoreModule.retireBackingForAttach` is removed entirely. The engine hook is optional (`module.retireBackingForAttach?.(…)` in `runDropMaintained`), and the isolation wrapper forwards it only when the underlying module has it, so `drop maintained` on the store is now catalog-only, like memory. Docs updated: backing-host.ts header, store.md § Secondary Indexes (also corrected the index-entry example, whose value is the row's data key, not empty), materialized-views.md and mv-constraints.md (removed the "store rebuilds indexes at detach" sentences), engine `vtab/module.ts` doc for the hook.

## Tests

- **New** `backing-host.spec.ts` › `backing-host writes keep every index store equal to a fresh rebuild`. A bare `StoreModule` table with a composite PK, an explicit index over a NOCASE column, a partial index (`where v > 0`), and a declared `unique` (hidden `_uc_tag`). The spec drives the host directly through point upserts (insert, a case-only change under NOCASE, partial-scope transitions in both directions, the same key twice in one batch, NULL→value on the UNIQUE column), then `delete-key`, `delete-by-prefix`, `replace-all`, and finally `replaceContents`. After each step it commits and compares every index store's key=value set, byte for byte, with `buildIndexEntries` run over the committed data store into a scratch `InMemoryKVStore`. Mutation-checked: removing the `applyMaintenance` index loop fails it at "point ops"; routing indexed `replaceContents` back to the streaming path fails it at "replaceContents".
- **Trimmed** `mv-store-backing.spec.ts` › `an index seek sees rows written by row-time maintenance and refresh`. This is the ticket's reproduction, now SQL-level only (engine-driven end to end). The entry-count helper was dropped because the byte-level spec above covers it.
- **Retitled** `mv-store-backing.spec.ts` › `a detached store maintained table keeps the index entries its derivation wrote`. The assertions are unchanged. It now pins host maintenance across detach: UNIQUE rejects a duplicate of a create-fill row, and the explicit index finds a row-time row.

Runs: `yarn workspace @quereus/store test` (2023 passing), `yarn test` (all workspaces green), `yarn test:store` (11198 passing, 30 pending), `yarn build`, `yarn typecheck`: all clean.

## Known gaps / for the reviewer

- **Existing databases are not repaired.** A maintained table written before this change has index stores missing its derived rows. Nothing fixes that now: `refresh` writes only deltas, and the detach rebuild is gone. Per AGENTS.md ("backwards compat: don't worry yet") nothing was added. Dropping and recreating the index, or the table, repairs it.
- The reproduction spec and the new byte-level spec use the bare `StoreModule` and the non-atomic in-memory provider. The `AtomicBatch` path of `replaceByDiff` and the `IsolationModule(StoreModule)` read path are covered only indirectly, by `yarn test:store` (LevelDB, isolated), including `51.7-maintained-table-attach-detach.sqllogic`.
- `replaceByDiff` now runs for non-replicating indexed tables. It loads the committed contents into memory beside the new rows, where the streaming path did not. A NOTE at the site says what to do if that becomes memory-bound.
- `enforceSecondaryUniqueForMaintenance` still scans the data store (ticket scope). A NOTE there records that the index seek is now possible, because index ops are queued before it runs.
- Placement choice: `maintainIndexesForChange` / `hasSecondaryIndexes` live on `StoreTableConstraints` (inherited by `StoreTable`), next to the seam they wrap, rather than on `StoreTable` itself.
