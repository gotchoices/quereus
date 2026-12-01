description: Under the isolation layer, the uniqueness check against rows the current transaction has already staged now looks the new values up in the staged-row table's own index instead of scanning every staged row, so a large transaction's inserts and first updates no longer slow down as it grows.
architecture: docs/design-isolation-layer.md#non-pk-unique-conflict-checkmergeduniqueconstraints
files:
  - packages/quereus-isolation/src/isolated-table.ts (`findOverlayUniqueConflict`, `overlaySeekIndex`, `underlyingSeekIndex`, `seekableUniqueIndex`, `enforcementCollationsAreSeekable`, module-level `overlayUniqueConstraintFor`)
  - packages/quereus-isolation/test/counting-memory-module.ts (new shared test helper)
  - packages/quereus-isolation/test/isolation-layer.spec.ts (two new tests; existing Phase 2 counting test now uses the helper)
  - packages/quereus-store/test/isolated-store.spec.ts (comment rename only)
  - docs/design-isolation-layer.md (§ Non-PK UNIQUE Conflict, § Trade-offs)
----
# Isolation: the uniqueness check on staged rows seeks instead of scanning

## Terms

*Overlay*: the per-connection, per-table memory table that holds this transaction's staged rows. *Tombstone*: an overlay row marking a deletion. *Phase 1 / Phase 2*: the two halves of `findMergedUniqueConflict`. Phase 1 searches the overlay. Phase 2 searches committed rows that have no overlay entry.

## What changed

- **Phase 1 seeks.** `findOverlayUniqueConflict` runs one equality seek (`makeSecondaryIndexEqSeekFilter`) on the overlay's own copy of the rule's index when one resolves, and falls back to the full scan otherwise. The per-row loop is unchanged (skip tombstones, skip `selfPks`, `rowMatchesUniqueConstraint`), because the seek is a request the overlay never negotiated.
- **One shared gate.** `canSeekForConstraint` became `seekableUniqueIndex(table, schemaIndexes, tableUc, baseUc)`, with the collation half split out as `enforcementCollationsAreSeekable(baseUc)`. Phase 2 calls it through `underlyingSeekIndex(uc)` (same arguments as before, so behaviour is unchanged). Phase 1 calls it through `overlaySeekIndex(overlay, uc)`.
- **Finding the overlay's copy of the rule.** `overlayUniqueConstraintFor` matches on `derivedFromIndex`, else `name`, else an unnamed rule with the same column list. If zero or several match, the full scan is used. The index is resolved on every call, with no cache, because index DDL and ALTER can change the overlay's schema mid-transaction.
- **Comments and docs.** Updated the doc comments, the reason given for the same-key update gate (in `update` and on `committedRowOwesUniqueCheck`), and docs/design-isolation-layer.md: Phase 1 description, a "When a phase may seek" paragraph, the gate's O(N²) rationale, and Trade-offs, where the "Phase 1 always scans" line is gone and the cases where a scan remains are listed.

## Probe: which rule shapes the overlay resolves

A scratch probe (deleted) called `overlay.getUniqueConstraintIndex` on every overlay rule copy. **All shapes resolve to an index**:

- column-level `unique` → `_uc_u`
- table-level `unique (x, y)` → `_uc_x_y`
- `create unique index cu` → `cu`
- partial `create unique index du … where flag = 1` → `du`
- `text collate nocase unique` → `_uc_u`, keyed NOCASE
- `constraint named_u unique (u)` → `named_u`

Every unnamed rule already has a minted `_uc_<cols>` name, so the name lookup succeeds. No `debt-` ticket was needed. A second scratch check (deleted) confirmed that a `create unique index … where` and an `alter table … add constraint … unique` issued mid-transaction are both caught by the merged check afterwards (the error names `t`, not the overlay).

## Timing (scratch script, deleted)

The table was `t (id integer primary key, g integer, u integer, v text)` with `create unique index` on `u`, 5,000 committed rows, and S rows staged earlier in the same transaction. Each figure is the mean of 100 prepared-statement runs.

| S staged | insert before | insert after | first update before | first update after |
|---|---|---|---|---|
| 500 | 0.77 ms | 0.035 ms | 1.13 ms | 0.077 ms |
| 1,000 | 1.53 ms | 0.078 ms | 1.98 ms | 0.057 ms |
| 2,000 | 2.50 ms | 0.048 ms | 2.93 ms | 0.105 ms |
| 4,000 | 6.16 ms | 0.058 ms | 7.28 ms | 0.094 ms |

The same insert with no uniqueness rule costs 0.024–0.076 ms on this machine, so the cost after the change is flat and at that baseline.

## Tests added

- `Phase 1 seeks the overlay's copy of the rule's index — index-derived or declared — instead of scanning every staged row` (isolation-layer.spec.ts): the regression guard. It uses a counting overlay module (`IsolationConfig.overlay`), stages 1,000 rows in a table with both a `create unique index` and a declared `unique` (the two branches of `seekableUniqueIndex`), and asserts that one more insert makes the overlay yield ≤ 5 rows. It then checks that a staged duplicate is still rejected on each rule. With the overlay seek disabled it fails (2,000 rows yielded).
- `a collated rule finds a case-variant staged in the same transaction through the overlay seek`: stages `'a@x'` in a `text collate nocase unique` column, then calls `update()` directly with `'A@X'`. It asserts the result is the merged check's (`UNIQUE constraint failed: t (email)`, `existingRow` `[1, 'a@x']`). The overlay's own enforcement, the fallback if Phase 1 misses, names `_overlay_t_…`. With Phase 1 disabled this test fails.
- New helper `test/counting-memory-module.ts` (`CountingMemoryModule`, optional `hideUniqueConstraintIndex`). The existing Phase 2 counting test's inline copy was replaced with it. The sibling ticket `isolation-secondary-read-seeks-overlay-index` (still in implement) is told to reuse this helper.

## Validation run

- `yarn workspace @quereus/isolation typecheck`: clean.
- `yarn workspace @quereus/isolation test`: 467 passing.
- `yarn build`: clean.
- `yarn test`: all workspaces green (quereus 11,205 passing; vitest suites all passed).
- `yarn test:store`: 11,198 passing, 30 pending, 0 failing.

## For the reviewer: known gaps and things to check

- **Index collation differs from the rule's**: checked by inspection only. The memory overlay resolves a rule's index by name, so it cannot pick a differently collated index. A host overlay is bound by the `getUniqueConstraintIndex` contract. The collation gate is shared with Phase 2.
- **Host-supplied overlay without `getUniqueConstraintIndex`**: keeps the full scan for declared rules, and seeks only index-derived ones, whose index is found in the overlay schema. No test covers a host overlay that lists an index in its schema but cannot seek it. That overlay would have to fail `query()` on a named index, which the default overlay never does.
- **Pre-existing stale comments left alone**: the test comment at isolation-layer.spec.ts ~2280 and the `createIndex` doc in isolation-module.ts ~1343 both say `findMergedUniqueConflict` "scans the underlying" / "only scans the underlying". Phase 1 already searched the overlay before this change, and the mid-transaction probe shows the merged check catches the staged duplicate. Reword them if you agree. They predate this ticket.
- The `tombstoneIndex` parameter of `findUnderlyingUniqueConflict` is unused. That predates this ticket and was left as is.
