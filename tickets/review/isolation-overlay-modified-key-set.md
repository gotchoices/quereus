description: Under the isolation layer, reads by a non-primary column now learn which committed rows the transaction's changes hide from a list of changed keys kept in memory as the transaction writes, instead of re-reading every changed row on each read. Review that the list can never drift from the transaction's actual changes.
architecture: docs/design-isolation-layer.md#index-scan-merge
files:
  - packages/quereus-isolation/src/overlay-key-index.ts (new: `OverlayKeyIndex`, `invalidateOverlayKeyIndex`, `recordOverlayKey`, `resolveOverlayKeyIndex`)
  - packages/quereus-isolation/src/isolated-table.ts (`writeOverlay`, `soleKeyWritten`, `invalidateOverlayKeys`, `restageAsTombstone`, `collectOverlayDelta`, `makePkShadowKeyOf`, `onConnectionRollbackToSavepoint`; `mergedQuery` / `mergedSecondaryIndexQuery` / `mergedUnorderedQuery` now pass the overlay state)
  - packages/quereus-isolation/src/isolation-types.ts (`ConnectionOverlayState.keyIndex`, `.keyIndexEpoch`)
  - packages/quereus-isolation/src/isolation-module.ts (`invalidateOverlayKeyIndexes`, `invalidatingOverlayKeyIndexes`; `alterTable` / `createIndex` / `dropIndex` now wrap private bodies `alterTableAndOverlays` / `createIndexAndForward` / `dropIndexAndForward`)
  - docs/design-isolation-layer.md (§ Rollback to Savepoint step 3, § Index Scan Merge, § Trade-offs)
  - packages/quereus-isolation/test/isolation-layer.spec.ts (`describe('the overlay key index stays in step with the overlay')`)
----
# Review: isolation keeps the transaction's modified primary keys in memory

First of two read-side tickets split from `isolation-non-primary-merge-reads-use-an-overlay-index`. The follow-on, `isolation-secondary-read-seeks-overlay-index` (already in `implement/`), removes the remaining full scan. **This ticket makes no read faster on its own**: `collectOverlayDelta` still full-scans the overlay for the in-range live rows. It only replaces the scan's other output, the set of modified keys, with a maintained structure, and makes that structure correct.

## Terms

*Overlay*: the per-connection, per-table memory table holding the transaction's staged rows. *Tombstone* (deletion marker): an overlay row flagged deleted, carrying the deleted row's primary key. *Shadowing*: a merged read hides every committed row whose primary key has any overlay row, live or tombstone. *Key index*: the new in-memory set of those keys, `ConnectionOverlayState.keyIndex`.

## What was built

- `OverlayKeyIndex` (overlay-key-index.ts): a `Map<key string, add-counter>`. `add(pk)` records a key the first time it is seen and never removes. `snapshot()` captures the counter and returns a test that answers true only for keys added at or before the capture, so writes a statement makes while its own read is open (a cascade into the same table) stay invisible to that read, as with the old single up-front scan. `build()` is one full overlay scan. The key encoding is built once from `makePkKeySerializer` and stored in the object, so build, add and probe cannot disagree. An unpopulated schema still keys every row as `''`.
- Invariant (doc comment on `ConnectionOverlayState.keyIndex`): while defined, the key set equals the overlay's keys. `undefined` = stale, and the next merged read rebuilds. Invalidation replaces the field and never mutates the old object, so an open read's snapshot stays frozen.
- Write side: every `overlay.update` in `IsolatedTable` goes through `writeOverlay`. It adds the written row's key for an `ok` insert or update that echoed its row, evicted nothing (`evictedRows` empty) and kept its key (old key encodes the same as the new). Anything else invalidates: a delete, a non-`ok` result, a thrown error (rethrown unchanged), an `ok` with no row (an IGNORE, or a host overlay module that does not echo the row), an eviction, a moved key. The one delete that keeps its key is the delete-then-tombstone pair in the key-changing update arm, now `restageAsTombstone`. That pair invalidates if anything throws between its two writes.
- Rollback to a savepoint (including the statement savepoint a failed statement rolls back): `onConnectionRollbackToSavepoint` calls `IsolationModule.invalidateOverlayKeyIndexes(db)`, which sweeps every overlay whose `state.db` is this `Database`, so a renamed table's overlay is reached too.
- DDL: `alterTable`, `createIndex` and `dropIndex` now delegate to private bodies through `invalidatingOverlayKeyIndexes`, which invalidates every overlay of that table, on every `Database`, in a `finally`. This covers `alter-migration.ts`'s direct overlay writes (marker drops and reinserts, the NOT NULL backfill) and `set collate`, which changes the key encoding.
- Read side: `collectOverlayDelta(state, filterInfo)` gets or rebuilds the key index, takes the snapshot, then runs the live-row scan. The shadow test is `snapshot(pkIndices.map(i => row[i]))`. The scan no longer builds a key set.

## Deviations from the implement ticket (please weigh)

- **A second state field, `keyIndexEpoch`.** The ticket specified one field. Without the epoch, a write or invalidation landing while a rebuild's scan is suspended could leave a stale index stored for the rest of the transaction. Writes record nothing while the field is `undefined`, and a rollback restores rows outside `writeOverlay`. The epoch goes up on every invalidation and on every write made while the index is stale. `resolveOverlayKeyIndex` stores its result only if the epoch did not move, and otherwise uses the result for that one read. No in-tree path interleaves a write with a read's setup today; the guard costs about five lines. Concurrent readers that both rebuild each get a complete set, and the first to finish stores it. A half-built index is never published.
- **`collectOverlayDelta`'s signature changed** from `(overlay, filterInfo)` to `(state, filterInfo)`, and the two merged strategies take the state too, because the key index lives on the state. The follow-on ticket only refers to the function by name.

## Known gaps / things to check

- No timing improvement in this ticket (see top). The live-row scan remains until the follow-on lands.
- A read that finds the index stale scans the overlay twice: rebuild, then live rows. Tripwire `NOTE:` at `collectOverlayDelta`. Combined with "an `ok` with no row invalidates" (the ticket's deliberate rule), an `INSERT OR IGNORE` that keeps hitting overlay-side PK conflicts, interleaved with secondary reads, now costs two scans per read where it used to cost one. Niche, but it is a regression for that pattern.
- Savepoint rollback invalidates in the `IsolatedConnection` callback, before the overlay's own memory connection restores its rows. That is sound only because no merged read runs inside the `Database` broadcast loop between the two calls. If one could, a rebuild there would store pre-rollback keys. The epoch does not catch it, because the invalidation came before the rebuild started.
- The serializer comes from the `tableSchema` of whichever `IsolatedTable` instance rebuilds. After an ALTER, the next rebuild normally comes from a freshly connected instance with the new schema. An instance connected before the ALTER that later served a merged read would store an index keyed by the old encoding. I found no in-tree path that does this (statements connect fresh instances, and the long-lived callback instance never reads), but the old per-read code had the same exposure only for one read.
- Checked by reading the code, no test added: committed-snapshot reads and reads with no pending changes return before the merged branch. A poisoned overlay raises in `query()` before the merged branch. A host-supplied overlay module is handled by the "`ok` with no row invalidates" rule.

## Tests added (isolation-layer.spec.ts, `the overlay key index stays in step with the overlay`)

Each test builds the key index with a secondary-index read, changes overlay rows outside the ordinary write path, then reads again. I confirmed each one **fails** with its invalidation site disabled, so they exercise the key-index path and not a full-scan fallback:

- `rollback to a savepoint brings back a row deleted after it`: savepoint taken after the overlay exists, then delete, read, `rollback to`, read. Pins the per-`Database` sweep. Without it, row 1 stays hidden.
- `a failed statement un-stages the rows it wrote before failing`: a multi-row UPDATE stages row 1, then hits a UNIQUE violation on row 2. Pins the statement-savepoint path. Without the sweep, row 1 vanishes from the read.
- `an ALTER that moves a deleted row's key keeps the row hidden`: on a table with no declared primary key, `alter column x set not null` backfills NULL → DEFAULT, moving the committed row's key and its deletion marker. Pins the DDL `finally`. Without it, the deleted row comes back.

No new shadowing tests. These existing tests cover updated out of range, updated in range and deleted on the merged secondary read, which now goes through the key index: `secondary index scans` (`handles range scans…`, `returns updated rows from overlay…`, `filters out tombstoned rows…`, `handles update that changes index key value`) and the test near "a merged secondary-index scan shows neither a staged delete nor a stale pre-update value". For keys spelled differently that name the same row (NOCASE, TIMESPAN, bigint, a NULL key member), the existing tests in `null-pk-shadow-key.spec.ts` and `merged secondary-index key encoding (bigint / collation)` pass unchanged.

## Validation run

- `yarn workspace @quereus/isolation typecheck`: clean.
- `yarn workspace @quereus/isolation test`: 465 passing.
- `yarn build`: succeeds.
- `yarn test`: all workspaces green (quereus 11205 passing / 23 pending; no failures anywhere).
