description: Under the isolation layer, every insert into a table with a uniqueness rule, and the first update of each row, scans every row the current transaction has already staged to look for a duplicate. Look the new values up in the staged-row table's own copy of the rule's index instead, so a large transaction's writes stop slowing down as it grows.
architecture: docs/design-isolation-layer.md#non-pk-unique-conflict-checkmergeduniqueconstraints
files:
  - packages/quereus-isolation/src/isolated-table.ts (`findOverlayUniqueConflict`, `findMergedUniqueConflict`, `findUnderlyingUniqueConflict`, `canSeekForConstraint`, `rowMatchesUniqueConstraint`)
  - packages/quereus-isolation/src/filter-info.ts (`makeSecondaryIndexEqSeekFilter`)
  - packages/quereus-isolation/src/isolation-module.ts (`createOverlaySchema`: overlay uniqueness rules are copies with the same name, columns and `derivedFromIndex`, and the predicate narrowed to live rows)
  - packages/quereus/src/vtab/memory/layer/manager.ts (`getUniqueConstraintIndex`, `findIndexForConstraint`: resolves a rule's index by `derivedFromIndex`, else by `uc.name ?? _uc_<columns>`)
  - packages/quereus/src/vtab/table.ts (`VirtualTable.getUniqueConstraintIndex` contract)
  - docs/design-isolation-layer.md (§ Non-PK UNIQUE Conflict, § Trade-offs)
  - packages/quereus-isolation/test/isolation-layer.spec.ts
----
# Isolation: the uniqueness check on staged rows seeks instead of scanning

Split from the plan ticket `isolation-non-primary-merge-reads-use-an-overlay-index`. This ticket is independent of the two read-side tickets and touches different functions.

## Terms

*Overlay*: the per-connection, per-table memory table holding this transaction's staged rows. *Tombstone*: an overlay row marking a deletion. *Phase 1 / Phase 2*: the two halves of `findMergedUniqueConflict`. Phase 1 searches the overlay; Phase 2 searches committed rows that have no overlay entry. Phase 2 already seeks the underlying's enforcing index (sibling ticket `isolation-declared-unique-check-scans-committed-table`, landed).

## Measured target

At 5.7.1, with `T (id integer primary key, g integer, u integer, v text)` and `create unique index` on `u`, an `insert` costs 0.63 / 1.17 / 2.08 / 3.71 ms with 500 / 1,000 / 2,000 / 4,000 rows staged earlier in the transaction. A first update of an untouched committed row costs 0.82 / 1.26 / 2.24 / 4.15 ms. The same insert with no uniqueness rule costs 0.03–0.05 ms, flat. Target: flat in the number of staged rows. Measure with a scratch script (not committed) and put the before/after numbers in the handoff.

## Design

`findOverlayUniqueConflict` currently runs `overlay.query(makeFullScanFilterInfo())` and tests every live row. Change where its candidates come from: when the overlay has an index that can answer the rule, run one equality seek for the new row's values (`makeSecondaryIndexEqSeekFilter(index, newRow)`, as Phase 2 does) and test only what comes back. Otherwise keep the full scan. The per-row loop stays as it is (skip tombstones, skip `selfPks`, `rowMatchesUniqueConstraint` with the shared `compares` and predicate), because the seek is a request: the overlay never negotiated it, and a host-supplied overlay may return every row.

### Which overlay index

Ask the overlay the same question Phase 2 asks the underlying, about the overlay's **own** copy of the rule:

1. Find the overlay's copy of `uc` in `overlay.tableSchema.uniqueConstraints`. `createOverlaySchema` makes copies with `...uc` that change only the predicate, and an ALTER can add rules later, so positions are not reliable. Match on `derivedFromIndex` when the rule has one; else on `name` when it has one; else on an unnamed rule with the same `columns` array, element by element. If zero or several match, use the full scan.
2. Resolve the index the same way `canSeekForConstraint` does, but against the overlay. For an index-derived rule, the overlay's `tableSchema.indexes` entry named `derivedFromIndex`. Otherwise `overlay.getUniqueConstraintIndex?.(overlayUc)`; the memory manager resolves it by `overlayUc.name ?? _uc_<columns>`, the hidden index it built for that rule, and returns the entry under its exact-case name, which its scan path resolves. A module without the method gets the full scan.
3. Apply the same gates: `indexCoversExactly(index, uc.columns)`, and the per-column collation check (the index must be keyed under the collation the rule is enforced under; a collation-blind type such as JSON or a temporal type under a non-BINARY collation is not seekable).

Refactor `canSeekForConstraint` so both phases share one gate, for example a function taking the table to ask, the schema index list to search for a derived rule, the rule as that table knows it, and the base rule (for `uniqueEnforcementCollations`). Do not copy it. Every overlay index and every overlay rule is narrowed to live rows, so the resolved index holds exactly the live staged rows inside the rule's scope; the base rule's predicate, re-applied per row, still decides membership.

Resolve the overlay index once per call of `findMergedUniqueConflict` (it is already called once per rule per write). Cache it only if a profile shows that resolution costs noticeable time; the overlay's schema can change mid-transaction (index DDL, ALTER), so a cache would need invalidating.

**Check first:** confirm with a quick probe that the overlay memory table returns an index from `getUniqueConstraintIndex` for each of the four rule shapes: a column-level `unique`, a table-level `unique (a, b)`, `create unique index`, and a partial `create unique index … where …`. Every overlay rule is partial (live rows only), and `findIndexForConstraint`'s column-set fallback returns undefined for a partial rule, so only the by-name lookup can succeed. If any shape returns undefined, it takes the full scan. Record which shapes do in the handoff, and if a shape cannot seek, file a `debt-` ticket in `backlog/` naming the memory manager site. Do not widen the memory module here.

### Documentation

- docs/design-isolation-layer.md § Non-PK UNIQUE Conflict, Phase 1: seeks the overlay's copy of the rule's index when one resolves and passes the gate; otherwise scans. § Trade-offs: delete "Phase 1 always scans the (small) overlay in full" and list when the scan remains.
- Update the doc comments on `findOverlayUniqueConflict` (it no longer calls the overlay "small" and scanned) and on `findMergedUniqueConflict` ("Phase 1 scans the small in-memory overlay").
- The comment in the same-key update arm of `update` ("Gated because the merged check scans the whole overlay per UC") is out of date. The gate is still worth keeping (it saves a committed-side lookup and a seek per rule), so reword the reason.

## Edge cases & interactions

- **Collated rule**: a `text collate nocase unique` column; stage `'a'`, then insert `'A'` in the same transaction; the conflict is found through the seek. Test, unless an existing test already stages both sides in one transaction (`unique-constraint-honors-column-collation` may only cover committed and staged rows together; check).
- **Index collation differs from the rule's**: a rule enforced under BINARY whose only overlay index is NOCASE (or the reverse). The gate either accepts it as sound or falls back. By inspection; the gate is shared with Phase 2, which already has tests.
- **Partial rule**: `create unique index … where flag = 1`; a staged row outside the predicate never conflicts, one inside does. The existing partial-UNIQUE isolation tests exercise this through the seek once it lands; run them.
- **NULL in a constrained column**: `checkMergedUniqueConstraints` returns before any search, and `rowMatchesUniqueConstraint` rejects NULL candidates. Unchanged.
- **The writer's own row**: `selfPks` is still skipped per candidate (a same-key update, a revived tombstone, a key-changing update passing both keys). Existing tests cover it.
- **REPLACE eviction of a staged row found by the seek**: the conflict row is the sliced overlay row and the eviction tombstones it, as today. Existing REPLACE tests cover it.
- **A tombstone returned by a seek**: cannot happen on the default overlay (indexes are narrowed), but a host overlay that ignores the seek returns tombstones; the existing per-row skip handles it.
- **Semantic-ordering columns** (TIMESPAN 'PT1H' against a staged 'PT60M'): the comparator in `compares` decides equality; the memory index is typed, so the seek finds the row. The existing TIMESPAN unique tests over isolation must pass.
- **Mid-transaction index DDL or ALTER** that adds or drops a rule or its index: the lookup runs on each call against the current overlay schema, so it cannot go stale. By inspection.
- **Overlay rows the overlay module would reject itself**: unchanged; the overlay still enforces its own copy of every rule on write (`NOTE:` in `update` about the PK-folded action).

## Regression guard (one test)

Use the counting overlay module from `isolation-secondary-read-seeks-overlay-index` (a `MemoryTableModule` whose tables count the rows `query` yields, passed as `IsolationConfig.overlay`), or create it in a shared test helper file if that ticket has not landed. Stage 1,000 rows in a table with a unique index, insert one more row, and assert that the overlay yielded only a small constant number of rows for the insert. Without the seek it yields about 1,000.

## Verification

- `yarn workspace @quereus/isolation test`, `yarn test`, `yarn build`; `yarn test:store` once, because the store suite runs uniqueness through isolation (`packages/quereus-store/test/isolated-store.spec.ts`).
- Scratch timing for the insert and the first update at S = 500 / 1,000 / 2,000 / 4,000; record the numbers in the handoff, then delete the script.

## TODO

- Probe which rule shapes the overlay memory table resolves through `getUniqueConstraintIndex`.
- Extract the shared seek gate from `canSeekForConstraint`; use it for Phase 2 (unchanged behaviour) and Phase 1 (the overlay's copy of the rule).
- Add the overlay-rule matching (derivedFromIndex, then name, then the exact column list) with the full-scan fallback.
- Switch `findOverlayUniqueConflict` to the seek when available; keep the per-row checks.
- Tests: the counting regression guard; the NOCASE staged-duplicate case if missing.
- Update the doc comments and docs/design-isolation-layer.md.
