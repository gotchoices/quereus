description: Under the isolation layer, reads by a non-primary column now learn which committed rows the transaction's changes hide from a list of changed keys kept in memory as the transaction writes, instead of re-reading every changed row on each read.
architecture: docs/design-isolation-layer.md#index-scan-merge
files:
  - packages/quereus-isolation/src/overlay-key-index.ts
  - packages/quereus-isolation/src/isolated-table.ts
  - packages/quereus-isolation/src/isolation-types.ts
  - packages/quereus-isolation/src/isolation-module.ts
  - docs/design-isolation-layer.md
  - packages/quereus-isolation/test/isolation-layer.spec.ts
----
# Isolation keeps the transaction's modified primary keys in memory

First of two read-side tickets split from `isolation-non-primary-merge-reads-use-an-overlay-index`. The follow-on, `isolation-secondary-read-seeks-overlay-index`, removes the remaining full scan of the overlay (the per-connection, per-table memory table holding the transaction's staged rows). This ticket makes no read faster on its own. It replaces the per-read collection of modified primary keys with a maintained structure.

## What landed (`ticket(implement): isolation-overlay-modified-key-set`)

- `OverlayKeyIndex` (`overlay-key-index.ts`): a map from encoded primary key to the add-counter value when the key was first added. Keys are only ever added. `snapshot()` returns a membership test frozen at that counter value, so writes a statement makes while its own read is open (a cascade into the same table) stay invisible to that read. `build()` is one full overlay scan. The key encoding (`makePkKeySerializer`) is fixed when the index is built, so build, add and probe use the same encoding.
- `ConnectionOverlayState.keyIndex` (invariant: while defined, it holds exactly the overlay's keys; `undefined` means stale) and `keyIndexEpoch` (a counter that stops a rebuild from storing its result if a write or invalidation landed during its scan).
- Write side: every `overlay.update` in `IsolatedTable` goes through `writeOverlay`. It adds the key for an `ok` insert or update that echoed its row, evicted nothing and kept its key; anything else invalidates. `restageAsTombstone` replaces a staged row with a deletion marker at the same key, so its delete keeps the index.
- Savepoint rollback (including a failed statement's savepoint) invalidates every overlay of the `Database`. `alterTable` / `createIndex` / `dropIndex` invalidate every overlay of the table in a `finally`.
- Read side: `collectOverlayDelta(state, filterInfo)` resolves the index, snapshots it, then scans only for in-window live rows.

## Review findings

Read the implement diff first, then the handoff. Ran `yarn workspace @quereus/isolation typecheck` (clean) and `yarn workspace @quereus/isolation test` (465 passing) before and after the review edits. I did not re-run the root `yarn test`: the review changed only comments and docs, and the implementer ran the full suite green.

**Correctness, checked by reading the code:**
- Every overlay write path. `grep "\.update(" packages/quereus-isolation/src` finds only `writeOverlay` and the three `alter-migration.ts` writes (marker drops/reinserts, NOT NULL backfill). Those three are reached only from `alterTable`, which is now wrapped. `flush.ts` writes the underlying table, not the overlay. Clear, commit, rollback, DROP and the ALTER PRIMARY KEY swap all replace or delete the state object, so the index goes with it.
- REPLACE eviction. The memory module reports rows evicted for UNIQUE conflicts at other keys in `evictedRows` (`layer/manager.ts`) and a same-key replacement in `replacedRow`. Eviction invalidates. A same-key replacement keeps the key, which is correct. A key-moving update that replaces the row at its new key is caught by the moved-key test.
- Savepoint routing. Every `IsolatedConnection` construction passes the table as its callback (`isolated-table.ts` `buildConnection`, `createConnection`, `createConnectionAsync`), so the per-`Database` sweep always runs.
- Epoch and concurrent rebuilds. Both values start `undefined`, so the first rebuild stores. A half-built index is never published. Writes made while the index is stale advance the epoch.
- The `keepsKey` flag on `writeOverlay` exists only for `restageAsTombstone`. That is a small smell, but it keeps the "every overlay write goes through `writeOverlay`" property, so I left it.

**Adversarial scenarios.** I ran these as a temporary spec, then deleted it. All passed, so no test was added:
- `insert or replace` evicting a staged UNIQUE row, and evicting a committed one, each followed by a secondary read.
- A key-moving update and its reverse, then an `insert or ignore` against a staged key, with secondary reads between.
- Nested savepoints `a` and `b` with a rebuild inside `b`, then `rollback to b` and `rollback to a`.
- A self-referencing ON DELETE CASCADE whose root delete is driven by a secondary-index predicate.

**Tests.** The three new tests each pin one invalidation site (savepoint sweep, statement savepoint, DDL `finally`). The implementer confirmed each fails with its site disabled. They meet the bar, so I kept them. None restate the implementation.

**Docs.** `design-isolation-layer.md` § Index Scan Merge did not mention the epoch, so I added one sentence. § Rollback to Savepoint step 3 listed the invalidation after the restore, but the code does it before; I corrected it and stated why that order is sound. § Trade-offs already records the declined per-row probe alternative.

**Tripwires parked (NOTE: at site):**
- The savepoint invalidation runs before the overlay's own connection restores its rows. This is sound only while no merged read can run inside the rollback broadcast. Parked at `IsolatedTable.onConnectionRollbackToSavepoint`, replacing a comment that said "either order" works.
- The serializer comes from whichever instance rebuilds. An instance connected before an ALTER would store an index in the old encoding. I found no in-tree path that does this. Parked at `IsolatedTable.makePkShadowKeyOf`.
- The double scan when a read finds the index stale, including the `INSERT OR IGNORE` regression from "an `ok` with no row invalidates". This was already parked by the implementer at `collectOverlayDelta`. The rule is deliberate: a host overlay module that never echoes rows would otherwise be misread as writing nothing.

**Major findings / tickets filed:** none. Nothing found reaches past the tripwires above.

**Type safety, cleanup, error handling:** no `any`. Thrown errors are rethrown unchanged after invalidation. The index holds only strings and counters and is dropped with its state, so there is nothing to release. Pre-existing editor hints (unused `tombstoneIndex` params, `_exhaustive`) predate this diff and are outside it.

**File size:** `isolated-table.ts` is 2,493 lines (`wc -l`); it was already large before this ticket, which added about 40 net lines. The new logic sits in its own `overlay-key-index.ts` (99 lines), which is the right split.
