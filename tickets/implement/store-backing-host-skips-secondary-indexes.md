description: When a store-backed table is kept up to date automatically from a query (a maintained table), the automatic writes skip the table's indexes, so a query that uses one of its indexes silently misses rows. Make those writes keep the indexes current, as ordinary writes do.
architecture: docs/store.md#secondary-indexes
repro: verified
files:
  - packages/quereus-store/src/common/backing-host.ts (`applyMaintenance` arms, `applyReplaceAll`, `replaceContents` both paths; module header "No secondary structures")
  - packages/quereus-store/src/common/store-table-constraints.ts (`updateSecondaryIndexes`, line ~87 — the per-row index maintenance seam to share)
  - packages/quereus-store/src/common/store-table.ts (DML callers of `updateSecondaryIndexes`: ~497, ~627, ~673, external-write ~739/~755)
  - packages/quereus-store/src/common/store-module.ts (`retireBackingForAttach`, ~line 295 — detach-time rebuild to remove)
  - packages/quereus-store/test/mv-store-backing.spec.ts (new failing reproduction `a store maintained table keeps its secondary indexes current`; detach test right after it)
  - packages/quereus-store/test/backing-host.spec.ts (direct host specs, incl. `delete-by-prefix`)
  - docs/store.md (§ Secondary Indexes, line ~422)
----
# Store maintained tables: derivation writes must maintain secondary index stores

## Defect (reproduced)

A store table has one data store plus one index store per secondary index: each explicit `create index`, and a hidden `_uc_<cols>` index behind every UNIQUE declared in the table definition (the table's *materialized* index set, `materializedSchema.indexes`). Ordinary DML keeps every index store in step via `StoreTableConstraints.updateSecondaryIndexes`.

A maintained table (`create table … using store maintained as select …`, or a `create materialized view … using store` backing) is written by `StoreBackingHost`, not DML. Every host write path writes the data store only:

- `applyMaintenance` — arms `upsert`, `delete-key`, `delete-by-prefix`, `replace-all` (`applyReplaceAll`). Row-time maintenance and `refresh materialized view` (the engine's refresh/reconcile issues one `replace-all` op — `materialized-view-helpers.ts` ~1417, ~1781) both land here. Ops queue through the module coordinator.
- `replaceContents` — create-fill only (`materialized-view-helpers.ts` ~682). Writes one committed provider batch outside the coordinator: a streaming path for non-replicating backings, and a diff path for backings tagged `quereus.sync.replicate = true`.

Reproduction now in the tree, currently **failing**: `packages/quereus-store/test/mv-store-backing.spec.ts` › `a store maintained table keeps its secondary indexes current` (plain `StoreModule`, in-memory provider). It fails at its first assertion: after a create-fill with a declared `unique` on `tag`, the hidden `_uc_tag` index store holds 0 entries against 1 data row. Before that assertion was added, the same spec showed the explicit-index miss: after row-time maintenance inserts row 2, `select id from mt where k = 'y'` returns `[]` while a full scan returns both rows. Run it with:

```
cd packages/quereus-store && corepack yarn test:single packages/quereus-store/test/mv-store-backing.spec.ts --grep "keeps its secondary indexes current"
```

The spec's helper `expectIndexStoresMatchData` asserts each named index store holds one entry per data row. That is valid only because every index in the spec is full (no partial predicate).

## Design

### One shared seam: "row changed → maintain indexes"

`updateSecondaryIndexes(inTransaction, oldRow, newRow, oldPk, newPk)` already produces exactly the right entries: it covers the materialized set, the partial-index predicate on both halves, per-column collations and transforms, and the data-key value. It currently picks its write target with the `inTransaction && this.coordinator` branch (coordinator vs direct `indexStore.put/delete`). Refactor it so the caller passes the write target, an index write sink, instead of the boolean:

```ts
/** Where index-maintenance writes go. */
interface IndexWriteSink {
	put(store: KVStore, key: Uint8Array, value: Uint8Array): void | Promise<void>;
	delete(store: KVStore, key: Uint8Array): void | Promise<void>;
}
```

Three sinks:
- **coordinator** — `coordinator.put/delete(key, store)`: DML in a transaction, and `applyMaintenance`.
- **direct** — `await store.put/delete`: DML outside a transaction (today's `else` arm) and the external-write path.
- **batch** — one `store.batch()` per index store, written after the data batch: `replaceContents`.

Keep the DML call sites' behaviour identical, for example with a small helper that maps today's `inTransaction` boolean to the coordinator or direct sink. Expose one public entry on `StoreTable` for the host, e.g. `maintainIndexesForChange(change: BackingRowChange, sink)`. It maps `insert` / `update` / `delete` to `(oldRow, newRow, oldPk from oldRow, newPk from newRow)` using `primaryKeyDefinition`. Take the PK from each side's own row: a collation-equal, byte-different PK upsert keeps one data key, but the stored index value is `encodeDataKey(newPk)`. Return early when `materializedSchema.indexes` is empty, so MV-sugar backings (which never carry indexes) pay nothing.

### `applyMaintenance`

Every arm already has the before-image and after-image of each realized change, and `changes` is the realized list. After the op loop, and **before** `enforceSecondaryUniqueForMaintenance`, run the seam over every change with the coordinator sink. The engine throws away the whole statement or transaction when a UNIQUE check fails, so index ops queued before the throw roll back with the data ops. Do it per change in order; `changes` already carries the effective before-image for each op, including repeated keys within one batch, because each arm reads the effective (pending-merged) row. Value-identical upserts produce no change, so they produce no index churn.

For `update`, the seam deletes the old index key and puts the new one. When the indexed columns did not change, both use the same key, and the coordinator nets that to a put. DML does the same today.

### `replaceContents`

- Non-replicating, no indexes: keep the streaming path untouched (byte-for-byte prior behaviour).
- Otherwise (replicating, **or** the table has materialized indexes): take the diff path. It snapshots committed old rows (deserialized) and computes insert / update / delete deltas. Then, after the data `batch.write()`, feed each delta through the seam with a batch sink: one batch per index store, then write each. Emit `DataChangeEvent`s only when `replicates`, as now. Rename the diff path so it no longer reads as replication-only.
- The deltas include deletes of displaced old keys, so stale index entries are removed, and byte-identical rows emit nothing on either side.
- Index batches are separate provider batches from the data batch. Atomicity across stores is not available here, as for every other store DDL-shaped write. Write data first, then indexes, and record a `NOTE:` that a crash between them leaves indexes behind data. ALTER rebuilds already accept that tradeoff (`rebuildSecondaryIndexes` NOTE).
- Rejected alternative: clear and rebuild each index store via `rebuildSecondaryIndexes` / `buildIndexEntries` after the fill. It is simpler, but it lives on the module (it needs the `KeyNormalizerResolver`), costs a full rewrite of every index on every fill even when nothing changed, and is a second index-writing code path. That is the class of drift the shared seam exists to prevent.

### Detach

Once the host maintains indexes, `StoreModule.retireBackingForAttach`'s rebuild is redundant. Remove the rebuild and its `ddlCommitPendingOps`. Check whether the engine needs the hook at all (`vtab/backing-host.ts` / module interface); if the hook is optional, drop the override. Keep the detach spec (`detaching a store maintained table …`, retitle it): it then pins host maintenance across detach. Update the backing-host.ts module header ("No secondary structures" section, last paragraph) and docs/store.md § Secondary Indexes (line ~422) to say the host maintains index stores.

### UNIQUE enforcement during maintenance

`enforceSecondaryUniqueForMaintenance` scans the data store rather than seeking an index. Leave it as is in this ticket; switching to the index seek is now possible but is a separate optimisation. If you touch it, keep the data-scan fallback for collation-mismatched indexes, as DML has.

## Tests

- The reproduction in `mv-store-backing.spec.ts` must pass. It covers create-fill (`replaceContents`), row-time upsert insert/update, delete-key, and `refresh` (`replace-all`).
- The ticket asked for a generalized check: after a sequence of maintenance ops, every index store equals a fresh rebuild from the data store. Put one such spec in `backing-host.spec.ts`. Drive the host directly with `upsert`, `delete-key`, `delete-by-prefix` and `replace-all`, then `replaceContents`, on a table with an explicit index, a partial index and a declared UNIQUE, with collation on an indexed column. After each step, compare every index store's committed key→value set, byte for byte, with what `buildIndexEntries` produces from the data store into a scratch `InMemoryKVStore`. If the store's own rebuild helper is awkward to call from a spec, compare against entries computed by the same seam over a full data scan. If that generalized spec subsumes the entry-count helper in `mv-store-backing.spec.ts`, keep only the SQL-level assertions there. One test per behaviour.
- Run `yarn workspace @quereus/store test` (or the package `test` script). Also run `yarn test:store` if time allows, because the store-mode logic tests exercise maintained tables (`51.7-maintained-table-attach-detach.sqllogic`) behind the isolation layer.

## TODO

- Refactor `updateSecondaryIndexes` to take an index write sink; keep DML/external-write behaviour identical via coordinator/direct sinks.
- Add the public `StoreTable` entry for the host (no-op when the materialized index set is empty).
- `applyMaintenance`: maintain indexes for every realized change via the coordinator sink, before UNIQUE enforcement.
- `replaceContents`: route indexed tables through the diff path; batch index writes after the data batch; events still gated on `replicates`; add the crash-window `NOTE:`.
- Remove the detach rebuild in `retireBackingForAttach` (and the override if optional); retitle and keep its spec.
- Update the backing-host.ts header and docs/store.md § Secondary Indexes.
- Add the generalized index-equals-rebuild spec in `backing-host.spec.ts`; make the reproduction pass.
- Run the store package tests, `yarn build`, `yarn typecheck`; ideally `yarn test:store`.
