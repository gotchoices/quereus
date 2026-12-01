description: Store-backed maintained tables (tables kept up to date automatically from a query) now keep their indexes current on every automatic write, so a query that uses one of their indexes no longer misses rows.
architecture: docs/store.md#secondary-indexes
files:
  - packages/quereus-store/src/common/write-sink.ts
  - packages/quereus-store/src/common/transaction.ts
  - packages/quereus-store/src/common/store-table-constraints.ts
  - packages/quereus-store/src/common/store-table.ts
  - packages/quereus-store/src/common/backing-host.ts
  - packages/quereus-store/src/common/store-module.ts
  - packages/quereus-store/test/backing-host.spec.ts
  - packages/quereus-store/test/mv-store-backing.spec.ts
  - docs/store.md, docs/materialized-views.md, docs/mv-constraints.md
----
# Complete: store maintained tables maintain their secondary index stores

## What was built

A store table keeps one data store plus one index store per secondary index (each `create index`, and a hidden `_uc_<cols>` index behind each declared UNIQUE). A maintained table is written by `StoreBackingHost` rather than DML, and every host write path used to write the data store only, so index seeks on a maintained table missed derived rows. A detach-time rebuild (`StoreModule.retireBackingForAttach`) patched over this for `drop maintained` only.

Now every host write path runs each realized row change through the same per-row index code DML uses (`StoreTableConstraints.updateSecondaryIndexes`), which takes an `IndexWriteSink` (store-addressed `put`/`delete`) instead of an `inTransaction` flag:

- `applyMaintenance` (row-time maintenance, `refresh`'s `replace-all`) queues index ops into the coordinator's transaction after the data ops and before declared-UNIQUE enforcement, so they roll back with the data.
- `replaceContents` (create-fill) takes the diff path (`replaceByDiff`) when the backing replicates **or** has index stores, writing data and index ops into one `TransactionCoordinator.beginWriteBatch()` batch: the provider's atomic batch when it has a shared commit domain, else the new `PerStoreBatch`. Backings with neither keep the streaming path (`replaceByStreaming`).
- `applyExternalRowChanges` goes through the same `maintainIndexesForChange` seam with `DIRECT_INDEX_SINK`.
- `TransactionCoordinator.commit` uses `beginWriteBatch()` too; `PerStoreBatch` replaces its inline per-store fallback, same order.
- `StoreModule.retireBackingForAttach` is removed; store detach is catalog-only, like memory.

The implementation is in the commit `ticket(implement): store-backing-host-skips-secondary-indexes`.

## Review findings

**Checked, by reading the diff first and then the surrounding code:**

- *Ordering within one `applyMaintenance` batch.* Index maintenance runs after the op loop, but each recorded change carries the before-image read during the loop (which sees earlier pending ops), so repeated keys chain correctly (insert → update → delete of the same key). Coordinator `put`/`delete` keep both the ordered `pendingOps` list and last-write-wins buckets, so a delete-then-put of the same index key (an update that leaves the indexed columns unchanged) commits correctly. DML already relied on this. Savepoint rollback discards index ops with data ops because both sit in the same `pendingOps`.
- *`replaceByDiff` batch ordering.* Index keys always carry the row's PK suffix, so two different rows never collide. Within one update delta the delete and put of the same key are applied in order by both `AtomicBatch` and per-store `WriteBatch`, the same sequence `commit` already sends.
- *PK sides.* `maintainIndexesForChange` takes each side's PK from its own row. A case-only PK change under NOCASE encodes to the same bytes, and the stored index value is `encodeDataKey(newPk)`, which byte-matches the data key the host wrote. In `applyExternalRowChanges` the delete now derives oldPk from the stored row instead of `op.pk`. These are collation-equal, so the key bytes are unchanged.
- *`hasSecondaryIndexes` vs what `updateSecondaryIndexes` iterates.* Both read `materializedSchema.indexes`, so the early return and the loop cannot disagree.
- *Removed hook.* The engine calls `module.retireBackingForAttach?.(…)` (`runtime/emit/alter-table.ts`), and the isolation wrapper assigns its forward only when the underlying module has the method, so removing it is safe. `rebuildSecondaryIndexes` is still used by the ALTER paths. No references remain to the removed behaviour in code or docs.
- *Docs.* `docs/store.md` § Secondary Indexes, `docs/materialized-views.md` § detach, `docs/mv-constraints.md` detach guarantee, the backing-host.ts module header, `store-table-base.ts` / `store-table.ts` doc comments and the engine `vtab/module.ts` hook doc all describe the new behaviour. The engine's `vtab/backing-host.ts` contract already said `applyMaintenance` "keeps secondary-index … bookkeeping", and the store now conforms.
- *Tests.* Mutation check: with the `applyMaintenance` index loop disabled, all three relevant specs fail. These are the byte-level `backing-host.spec.ts` rebuild comparison at "point ops", the SQL-level seek in `mv-store-backing.spec.ts` (so the planner really does use the index there), and the detach spec's UNIQUE rejection. The implementer had also mutation-checked the `replaceContents` routing. Each test covers a distinct contract (per-path byte equality, engine-driven seek, post-detach enforcement), so none was cut and none was added.

**Found and fixed inline (minor):**

- The `replaceByDiff` NOTE listed only crash exposure on non-atomic providers. An index read interleaved between the per-store writes sees the same gap, which falls short of the engine's "never partial" `replaceContents` contract. The NOTE now says so, and says to close it together with the coordinator commit's identical exposure if a non-atomic provider needs it.

**Tripwires (recorded at the site, not filed):**

- `replaceByDiff` materializes the committed rows beside the new rows for indexed non-replicating backings. NOTE at the site (implementer's).
- `enforceSecondaryUniqueForMaintenance` still full-scans although the index stores are now current when it runs. NOTE at the site (implementer's).
- Non-atomic-provider partial visibility of `replaceContents`. NOTE amended as above.

**Major findings:** none. No class-level gap found that a type, property test or boundary check would close beyond what the shared `updateSecondaryIndexes` seam already enforces: every writer now goes through the one function that produces index entries.

**Known gap accepted, not filed:** databases written before this change keep index stores missing their derived rows (refresh writes only deltas, and the detach rebuild is gone). AGENTS.md says not to worry about backwards compatibility yet. Dropping and recreating the index repairs it.

**Validation:** `yarn workspace @quereus/store test` (2023 passing), `yarn lint` (clean), `yarn test` (all workspaces passing, 0 failing). The implementer also ran `yarn test:store` (LevelDB behind the isolation layer, which covers the atomic-batch path of `replaceByDiff`). The only change in this pass is a comment, so it was not re-run.
