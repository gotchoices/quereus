description: Under the isolation layer, a read by an indexed non-primary column still scans every row the current transaction has staged, to find the staged rows that match. Look them up in the staged-row table's own copy of that index instead, so such a read costs the same however much the transaction has already written.
prereq: isolation-overlay-modified-key-set
architecture: docs/design-isolation-layer.md#index-scan-merge
files:
  - packages/quereus-isolation/src/isolated-table.ts (`collectOverlayDelta`, `mergedSecondaryIndexQuery`, `buildConstraintMatcher`, `resolveScanIndex`)
  - packages/quereus-isolation/src/filter-info.ts (`makeSecondaryIndexEqSeekFilter`: generalize to a leading-prefix seek)
  - packages/quereus-isolation/src/isolation-module.ts (`createOverlaySchema`, `createOverlayIndexSchema`: overlay indexes keep the base index's name and columns, narrowed to live rows)
  - packages/quereus/src/vtab/filter-info.ts (`makeIndexEqSeekFilterInfo`)
  - packages/quereus/src/vtab/memory/module.ts (`evaluateIndexAccess`: the memory module serves an equality on a leading prefix as a seek)
  - docs/design-isolation-layer.md (§ Index Scan Merge, § Which index is being scanned)
  - packages/quereus-isolation/test/isolation-layer.spec.ts, packages/quereus-isolation/test/pk-probe-unfiltered.spec.ts (the proxy pattern for a wrapped overlay module)
----
# Isolation: a secondary-index read seeks the overlay's matching index

Split from the plan ticket `isolation-non-primary-merge-reads-use-an-overlay-index`. Depends on `isolation-overlay-modified-key-set`, which supplies the shadow set without a scan. This ticket removes the other half of `collectOverlayDelta`'s full overlay scan: collecting the staged live rows inside the read's constraints.

## Terms

*Overlay*: the per-connection, per-table memory table holding this transaction's staged rows. Its schema copies every secondary index of the table under the same name and key columns, narrowed to live rows (`<tombstone> = 0` AND-ed onto any partial predicate the index already had; `createOverlaySchema`). *Window*: the constraints the underlying negotiated for the read, which `buildConstraintMatcher` re-applies to overlay rows.

## Measured target

At 5.7.1, `select id from T where g = ?` (index on `g`, 2,000 committed rows untouched, S rows staged earlier in the transaction) costs 0.49 / 1.09 / 2.15 / 4.18 ms at S = 500 / 1,000 / 2,000 / 4,000. Target: flat in S, as primary-key point reads already are. The delete workload from the plan ticket (self-referencing `Entity` with five cascading child tables; the cascade and the RESTRICT pre-check each read `Entity` by `component_id`) went from 1.75 to 0.17 ms per deleted row in the prototype. Measure both with a scratch script (not committed; the benchmark suite has no isolation cases yet, see backlog `feat-bench-isolation-and-sync-suites`) and put the before/after numbers in the handoff.

## Design

In `collectOverlayDelta`, before the full scan, try to build an **overlay seek plan** for the read. If one exists, gather candidate rows by running the plan against `overlay.query`; otherwise use the full scan as today. Either way, every candidate goes through the same filter as today: skip tombstones (a seek is a request, and a host-supplied overlay may answer with every row), slice off the tombstone column, apply `matchesWindow`. The shadow half comes from the key-index snapshot (previous ticket), taken before the candidates are read.

**Invariant:** the candidate set must be a superset of what the window admits from a full scan. Then the rows that survive the window are exactly today's rows, and the existing sort in `mergedSecondaryIndexQuery` puts them in merge order whatever order the seek emitted them in.

### When a seek plan exists

All of these must hold, or fall back to the full scan:

- The access path is `kind: 'index'` with role `secondary` (`resolveScanIndex` returned `type: 'secondary'`). The `unordered` path and any `moduleSeek` keep the full scan.
- `overlay.tableSchema.indexes` holds an index with exactly the path's index name (the memory module resolves names case-sensitively), and its key columns equal the descriptor's: same `columnIndex` in the same order, same `desc`, and the same collation after normalizing with `undefined` read as BINARY. The memory index BTree orders by `collation ?? BINARY` (see the `NOTE:` on `buildDescriptorComparators`). A name the underlying invented for one plan (lamina's `_compound_…`, `_column_<id>_`) matches nothing and falls back. That fallback is the case the old `NOTE:` described.
- The plan is `eqSeek` or `multiSeek`, and its EQ constraints bind a contiguous leading prefix of the index's key columns (column 0, then 1, …), each with at least one value. Range bounds on a later column are ignored by the seek and left to the window. Plans `rangeSeek`, `prefixRangeSeek`, `multiRangeSeek` and `scan` fall back. Put a `NOTE:` tripwire there: if staged-row volume makes range reads hot, extend the plan to range seeks.
- No seeked column has a semantic-ordering type (`hasSemanticOrdering(logicalType)`: TIMESPAN, JSON). The window compares those by the type's `compare`, and whether an overlay module's seek agrees is not guaranteed, so they keep the scan.

### The seeks

- `eqSeek`: one equality seek binding every EQ'd leading column to its single value.
- `multiSeek` (an `in (…)` list, which the per-statement foreign-key batches now emit): one equality seek **per distinct value of the leading column only**, leaving the remaining columns to the window. The planner writes a composite IN as per-column value lists (see `buildConstraintMatcher`'s doc comment), so seeking their cross product could multiply into many seeks. Seeking by the leading column alone stays a superset and does at most one seek per listed value.
- A NULL seek value matches nothing (the window rejects NULL), so skip that seek.
- Two seek values can reach the same rows when the index collation treats them as equal ('a' and 'A' under NOCASE). Deduplicate candidates by primary key, using the key index's serializer from the previous ticket or `makePkKeySerializer`. Never write a new key recipe.

Build each FilterInfo with a generalized `makeSecondaryIndexEqSeekFilter` in filter-info.ts that takes the overlay index, the prefix length and the values. It must still delegate to the engine's `makeIndexEqSeekFilterInfo`, so the access path and `idxStr` match what the memory module decodes. The memory module serves an equality on a leading prefix as a seek (`evaluateIndexAccess`, "Equality on leading columns only"); the scan layer reads the same `eqSeek` plan for a full key or a prefix. Confirm with one prefix case on a two-column index.

### Partial indexes

An overlay copy of a partial base index holds only live rows that satisfy the base predicate, so the seek skips staged rows outside it. The underlying's partial index skips its committed rows the same way, so the seek makes the two sides agree. The full-scan fallback does not filter on the predicate. Check once whether that lets a staged row that fails the predicate into a result when the planner chose the partial index and dropped the predicate's residual filter. If it does, that is an existing bug of the fallback path: file it in `backlog/` as a `bug-` ticket with a reproduction, and do not fix it here.

### Documentation

- Replace the `NOTE:` at `collectOverlayDelta` (rewritten by the previous ticket) with a description of the seek plan, the fallback cases, and the range-seek tripwire.
- docs/design-isolation-layer.md § Index Scan Merge, step 1: in-range live rows come from a seek of the overlay's same-named index when one matches; otherwise from the full scan. The window matcher runs either way, and the reasons the doc gives for it still hold. Update the sentence "the merged read deliberately never queries the overlay by the scan's index name" in § Why the Overlay Must Have Matching Indexes: it now does, but only for an index the overlay itself declares, and it never relies on the seek being exact. § Trade-offs: the full scan remains for invented index names, range plans, unordered paths, module-specific seeks and semantic-ordering columns.

## Edge cases & interactions

- **Rows that change position relative to the window** (a committed row updated out of the range, one updated into it, a deleted row, a staged row updated into the range and then back out): the overlay index holds each live row under its current values, and the key index shadows the committed copies. The existing secondary-scan tests cover the first three. Add one test only for the staged-row-moved-twice case if nothing covers it.
- **Multi-column index, prefix equality**: `where a = ?` against `index (a, b)` seeks a prefix. `where a = ? and b > ?` (a `prefixRangeSeek`) falls back. One test for the prefix seek, which is a new branch.
- **`in (…)` list**: `where g in (1, 2, 2, 3)` with staged rows at each value, and duplicates in the list; under NOCASE text, `in ('a', 'A')` returns each row once. One test for the NOCASE case, which covers deduplication.
- **An index name the underlying invented**: the tests in `describe('underlying-minted secondary index names …')` must keep passing on the fallback.
- **A host-supplied scan-only overlay** (`IsolationConfig.overlay`, the `ScanOnlyMemoryModule` proxy in `pk-probe-unfiltered.spec.ts`): its seek answers with every row, and the tombstone skip plus the window matcher keep the result correct. Run the existing tests that use that pattern; add one merged secondary-read case there if none reads by a secondary index.
- **Semantic-ordering columns**: `store-semantic-index-window-overlay` and the TIMESPAN window tests must keep passing (they take the fallback).
- **Reversed scans** (`order by g desc`): the seek ignores order and the existing sort uses the descriptor's direction. Covered by the existing test near "secondary-index scan emits (indexKey, pk) order across a tombstone revival".
- **Poisoned overlay**: `assertOverlayUsable()` runs before the merged branch. Unchanged.

## Regression guard (one test)

A test that pins the cost, so a later change cannot quietly bring back the scan. Wrap the overlay module through `IsolationConfig.overlay` (a `MemoryTableModule` whose tables are proxied so `query` counts the rows it yields, following the proxy in `pk-probe-unfiltered.spec.ts`). Stage 1,000 rows, run an indexed equality read whose answer has a handful of staged rows, and assert the overlay yielded at most a small constant number of rows (not about 1,000). The same test catches a write path that invalidates the key index on every write (previous ticket), because the rebuild would scan again. Put the counting module in a test helper file that `isolation-overlay-unique-check-seeks-overlay-index` can reuse; that ticket has landed: reuse its helper, `CountingMemoryModule` in `packages/quereus-isolation/test/counting-memory-module.ts`.

## Verification

- `yarn workspace @quereus/isolation test`, `yarn test`, `yarn build`.
- Scratch timing at S = 500 / 1,000 / 2,000 / 4,000 for the indexed equality read and the cascading delete. Record the numbers in the handoff, then delete the script.

## TODO

- Generalize `makeSecondaryIndexEqSeekFilter` to a leading-prefix seek.
- Add the overlay seek planner (index match, plan kinds, prefix extraction, semantic-type gate) as a small function or helper outside the 2,400-line `isolated-table.ts` where that reads naturally.
- In `collectOverlayDelta`: candidates from the seeks (deduplicated by key) or the full scan, then tombstone skip and window, unchanged.
- Tests: prefix seek, NOCASE `in` deduplication, the counting regression guard; add the moved-twice and scan-only-overlay cases only where coverage is missing.
- Check the partial-index fallback question; file a backlog bug if it reproduces.
- Update the `NOTE:` and docs/design-isolation-layer.md.
