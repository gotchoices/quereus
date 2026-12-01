description: Under the isolation layer, every read by a non-primary column re-reads all the rows the current transaction has changed, just to learn which committed rows those changes hide. Keep that list of changed keys in memory as the transaction writes, so a read can look a key up instead of rescanning.
architecture: docs/design-isolation-layer.md#index-scan-merge
files:
  - packages/quereus-isolation/src/isolated-table.ts (`collectOverlayDelta`, its `NOTE:`; every `overlay.update(` call inside `update`, `writeUncheckedCommittedRow`, `writeRelocatedRow`, `insertTombstoneForPK`; `onConnectionRollbackToSavepoint`)
  - packages/quereus-isolation/src/overlay-key-index.ts (new: the key set, its snapshot and its rebuild)
  - packages/quereus-isolation/src/isolation-types.ts (`ConnectionOverlayState`: add the key-set field)
  - packages/quereus-isolation/src/isolation-module.ts (`alterTable`, `createIndex`, `dropIndex`: invalidate in a `finally`; a sweep that invalidates every overlay of one `Database`)
  - packages/quereus-isolation/src/overlay-rows.ts (`makePkKeySerializer`, the one recipe for "same row?")
  - packages/quereus-isolation/src/alter-migration.ts (writes overlay rows directly: `applyPkRekeyMarkerDrops`, `reinsertPkRekeyMarkers`, `backfillStagedNotNull`; covered by the module-level invalidation, not edited)
  - docs/design-isolation-layer.md (§ Index Scan Merge, § Trade-offs)
  - packages/quereus-isolation/test/isolation-layer.spec.ts
----
# Isolation: keep the transaction's modified primary keys in memory

Split from the plan ticket `isolation-non-primary-merge-reads-use-an-overlay-index` (SiteCAD report, reproduced at 5.7.1). This is the first of two read-side tickets; `isolation-secondary-read-seeks-overlay-index` removes the other half of the scan and depends on this one. On its own this ticket does not make a read faster: the scan for in-range live rows remains until that ticket lands. Its job is to replace the scan's *first* output, the shadow set, with a maintained structure, and to make that structure correct.

## Terms

*Overlay*: the per-connection, per-table memory table holding this transaction's staged rows. *Tombstone*: an overlay row with the deletion flag set, carrying the deleted row's primary key. *Shadowing*: a merged read hides every committed row whose primary key has any overlay row (live or tombstone).

## Background

`collectOverlayDelta` (isolated-table.ts) runs on every merged read not driven by the primary key (`mergedSecondaryIndexQuery`, `mergedUnorderedQuery`). It scans the whole overlay to build (a) the set of all modified primary keys, keyed by `makePkKeySerializer`, and (b) the live rows inside the read's constraints. Per-read cost is proportional to the number of staged rows, so N reads in one transaction cost N²/2. Measured at 5.7.1: `select id from T where g = ?` costs 0.49 / 1.09 / 2.15 / 4.18 ms with 500 / 1,000 / 2,000 / 4,000 staged rows; a 4,000-row delete on a self-referencing cascading table costs 1.75 ms per row against 0.155 ms without isolation. A prototype that kept the key set in memory took that delete to 0.17 ms per row while the overlay held only tombstones.

Half (a) cannot come from an index seek: an updated row sits in the overlay's indexes under its new values, and tombstones are in no overlay index (every copied index is narrowed to `tombstone = 0`). So the set is maintained instead.

## Design

### The structure

A new module `overlay-key-index.ts` exports a small class, called `OverlayKeyIndex` here:

```ts
class OverlayKeyIndex {
	constructor(keyOf: (pk: readonly SqlValue[]) => string);   // from makePkKeySerializer
	/** Records that the overlay now holds a row at `pk`. Never removes. */
	add(pk: readonly SqlValue[]): void;
	/** A frozen view: true iff `pk` was added at or before the moment of the call. */
	snapshot(): (pk: readonly SqlValue[]) => boolean;
	/** One full overlay scan; every row (live or tombstone) adds its key. */
	static async build(overlay: VirtualTable, pkIndices: readonly number[], keyOf: ...): Promise<OverlayKeyIndex>;
}
```

Internally a `Map<string, number>` from key to the write counter value at which it was first added, plus the counter. `add` increments the counter and records the key only if absent. `snapshot()` captures the current counter `g`; the returned function answers `map.get(keyOf(pk)) <= g`.

The snapshot keeps today's read semantics exactly. Today the shadow set is collected once, before the first underlying row is pulled, and does not change while the read streams. A statement can write to the table between pulls of its own read (a cascade deleting rows of the same table that the scan has not reached yet, a key-changing update). With a live set, a row staged mid-read would vanish from the underlying side and be absent from the in-range rows collected at the start. The counter makes later additions invisible to an open read without copying the set.

`ConnectionOverlayState` gains `keyIndex?: OverlayKeyIndex`. `undefined` means stale: the next merged read that needs it rebuilds it with one scan (`OverlayKeyIndex.build`) and stores it. **Invalidation sets the field to `undefined` and never mutates the old object**, so a read that took a snapshot of the old object keeps a frozen, correct view. Writes made while the field is `undefined` record nothing: the rebuild will see them.

The serializer is built once per rebuild, from the `IsolatedTable`'s `tableSchema` at that moment, and stored inside the object, so builds, adds and probes all use the same encoding. Never copy the recipe out of `makePkKeySerializer` (an earlier shadowing bug came from a local copy drifting from it). Keep the existing degenerate case: a schema with no primary-key indices keys every row as `''`.

### Invariant

While `keyIndex` is defined, its key set equals the set of primary keys of the overlay's rows, live and tombstone. Every path that could break this either keeps it exact or invalidates. When in doubt, invalidate: a rebuild is one scan, the cost every read pays today.

### Where keys enter and leave the overlay

Read from the code at 5.7.1:

- Every write `IsolatedTable.update` makes goes through `overlay.update(...)`. Route all of those calls (in `update`, `writeUncheckedCommittedRow`, `writeRelocatedRow`, `insertTombstoneForPK`) through one private helper, for example `writeOverlay(overlay, args)`, which calls `overlay.update` and then records the outcome:
  - result `ok` with a `row` from an `insert` or `update`: `add` the row's primary key (`pkIndices` address overlay rows unchanged, since the tombstone column is appended after the table's columns).
  - an `update` whose `oldKeyValues` key differs from the written row's key: invalidate (the old key left). No in-tree path does this today. The guard is there in case one is added later.
  - result `ok` carrying `evictedRows` (the overlay's own memory module resolved a REPLACE by physically deleting other staged rows; see the comment in `writeUncheckedCommittedRow`): invalidate.
  - result `ok` with no `row`: invalidate. On the default memory overlay this means an `IGNORE` wrote nothing, but a host-supplied overlay module may write a row and still return no `row`, and the case is too rare to justify a narrower rule.
  - a `delete`: invalidate, with one exception. The key-changing arm for an existing overlay row deletes the row at `targetPK` and immediately writes a tombstone at the same key (`insertTombstoneForPK`), so the key never leaves; that delete may skip invalidation (pass a flag, or restructure the pair) as long as an exception between the two writes still invalidates.
  - any non-`ok` result, or a thrown exception: invalidate, then return or rethrow unchanged. Do not catch and swallow anything.
- **Rollback to a savepoint**, including the statement savepoint a failed statement rolls back (`Database._rollbackToSavepointBroadcast` reaches every registered connection): in `IsolatedTable.onConnectionRollbackToSavepoint`, invalidate **every overlay of this `Database`** through a module-level sweep (for example `IsolationModule.invalidateOverlayKeyIndexes(db)` over `connectionOverlays` entries whose state's `db` is this one). Sweeping by `db` rather than by this table's name avoids depending on which `IsolatedTable` owns the registered connection. The `NOTE:` in `buildConnection` explains that after a rename the covering connection can belong to the old name. The overlay's own memory connection restores its rows separately; the order of the two calls does not matter because the rebuild is lazy.
- **Commit and rollback**: the overlay state is deleted (`commitConnectionOverlays`, `clearConnectionOverlay`), and the key index goes with it. Nothing to do.
- **ALTER PRIMARY KEY** swaps in a fresh state object (`replaceOverlayForPrimaryKeyChange`), which starts with no key index. Nothing to do.
- **Other ALTER TABLE forms and index DDL** rewrite overlay rows outside `IsolatedTable.update`: dropped and reinserted deletion markers (`applyPkRekeyMarkerDrops`, `reinsertPkRekeyMarkers`, some called directly from `alterTable` rather than through `applyInPlaceOverlayChange`), a NOT NULL backfill that re-keys markers (`backfillStagedNotNull`), and `set collate` on a key column, which changes the serializer itself. In `IsolationModule.alterTable`, `createIndex` and `dropIndex`, invalidate the key index of every overlay of the table being changed (all `Database`s) in a `finally`. Index DDL does not move keys today; invalidating there costs one rescan and keeps the rule simple.
- A poisoned overlay (another connection's schema change made it unusable) must still raise before anything consults the key index: `query()` calls `assertOverlayUsable()` before the merged branch. Keep that order.

### The read

`collectOverlayDelta` keeps its signature and its full scan for half (b) (the next ticket replaces it). Half (a) changes: get or rebuild `state.keyIndex`, take `snapshot()` **before** the scan for live rows starts, and return `shadows: row => snap(pkIndices.map(i => row[i]))`. The scan no longer builds `modifiedPKs`. Taking the snapshot and collecting the rows both happen before the generator yields its first row, which matches the timing of today's single scan.

If the state has no overlay (`getOverlayState()` undefined), the merged branch is never reached. Defensive code is not needed beyond what already exists.

### Documentation

- Replace the `NOTE:` at `collectOverlayDelta` with one that describes the key index and states that the live-row half is still a full scan, until `isolation-secondary-read-seeks-overlay-index` changes it.
- docs/design-isolation-layer.md § Index Scan Merge, step 1: the modified-key set comes from a per-overlay key index, maintained on each overlay write and rebuilt by one scan after invalidation. List the invalidation triggers above. The paragraph on `makePkKeySerializer` still applies. § Trade-offs: record the cost (memory proportional to the overlay, one more structure every overlay write path keeps in step) and the alternative that was declined (probing the overlay by primary key for each committed row: no second structure, but slower than a set lookup for a large read over a small overlay, which is the common case).

## Edge cases & interactions

- **Shadowing correctness** (a test for each, unless the suite already covers it on a merged secondary read; check `describe('secondary index scans')` and the test near "a merged secondary-index scan shows neither a staged delete nor a stale pre-update value" first): a committed row updated out of the read's range, one updated into it, and one deleted. All three must hide the committed copy. These now go through the key index, so a test that already exists covers the new path and needs no copy.
- **Savepoint rollback**: `begin; savepoint s; delete from t where id = 1;` then a read by the secondary column (which builds the index), `rollback to s;` and the same read again: row 1 is back. Test.
- **Failed statement**: a multi-row delete or update that stages some rows and then fails (a RESTRICT foreign key on a later row, or a UNIQUE violation), with a secondary read before and after: the rows staged before the failure are visible again after it. Test.
- **Mid-transaction ALTER**: stage a delete, do a secondary read, then `alter table … alter column <pk column> set collate nocase` (or another arm that rewrites overlay rows), then read again. The result must match a fresh rebuild. One test.
- **Keys whose spelling differs but which name the same row**: a NOCASE text primary key, a TIMESPAN key ('PT1H' and 'PT60M'), a bigint key, a NULL member of a synthesized all-columns primary key. The serializer handles all of these, and existing tests (`null-pk-shadow-key.spec.ts`, the bigint and NOCASE tests in `isolation-layer.spec.ts`) already exercise the merged secondary read. Run them; no new tests.
- **Snapshot semantics during a statement that writes the table it is reading**: verified by inspection (the counter) and by the existing suite, including cascade and RETURNING tests. Do not change visibility in this ticket.
- **Reads with no pending changes, and committed-snapshot reads** (`readCommitted`) return before the merged branch and never touch the key index. Check by inspection.
- **Overlay module supplied by the host** (`IsolationConfig.overlay`): `build` scans with `makeFullScanFilterInfo()` exactly as today, and `add` reads keys only from a returned `row`. The rule "`ok` with no `row` invalidates" handles a module that does not echo the written row. Check by inspection.

## Verification

- `yarn workspace @quereus/isolation test` and `yarn test` (the memory-backed engine suite runs over isolation in places); `yarn test:store` is not needed.
- `yarn build` type-checks.
- No timing target for this ticket (see the top). Record in the handoff that the scan for live rows remains.

## TODO

- Add `overlay-key-index.ts` with the class above (build, add, snapshot).
- Add `keyIndex?` to `ConnectionOverlayState`, with a doc comment that states the invariant and "undefined = stale".
- Route every overlay write in `isolated-table.ts` through one recording helper, applying the rules above.
- Invalidate on rollback to a savepoint (sweep every overlay of the `db`), and in `alterTable` / `createIndex` / `dropIndex` in a `finally`.
- Switch `collectOverlayDelta`'s shadow half to a snapshot of the key index; drop `modifiedPKs` from the scan.
- Tests: savepoint rollback, failed statement, mid-transaction ALTER; add shadowing tests only where coverage is missing.
- Update the `NOTE:` and docs/design-isolation-layer.md (§ Index Scan Merge, § Trade-offs).
