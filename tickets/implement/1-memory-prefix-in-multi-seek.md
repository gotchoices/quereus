description: On the in-memory table module, a query that matches a list of values against the first column(s) of a multi-column index reads the whole table instead of looking each value up in the index. Make it look each value up, so the bulk foreign-key delete path (which sends exactly this shape) stops scanning child tables.
architecture: docs/memory-table.md
files:
  - packages/quereus/src/vtab/memory/module.ts (`evaluateIndexAccess`: the prefix-range arm and the "Equality on leading columns only" arm with its `NOTE:`)
  - packages/quereus/src/vtab/memory/layer/scan-plan.ts (`ScanPlan`, the `isMultiSeekPlan` decode: `inCount`, `seekWidth`, `equalityKeys`)
  - packages/quereus/src/vtab/memory/layer/scan-layer.ts (`scanLayerResolved` multi-seek arm, `orderSeekKeys`, the prefix walk: `walkStartKey`, `lastKeyOfSeekGroup`, `walkIsExhausted`)
  - packages/quereus/src/vtab/memory/layer/plan-filter.ts (`resolveScanComparators`: sizes `equalityPrefix` comparators from `plan.equalityPrefix`)
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts (multi-seek arms; read only — they already build a `plan=5` seek over whatever `seekColumnIndexes` the module returns, including fewer columns than the index has)
  - packages/quereus/src/planner/rules/access/rule-key-set-seek.ts (`claimedIndex`: will now accept the memory module's claim of a runtime set on the leading column of a composite index)
  - packages/quereus/src/runtime/fk-statement-batch.ts (`batchedKeyMatch` `NOTE:` — drop the one-column half)
  - packages/quereus/test/logic/07.9.1-in-value-list-composite-index.sqllogic (existing composite multi-seek logic tests; add the prefix cases here)
  - docs/memory-table.md (§ Current Limitations, line ~782: "A multi-value `IN` on a leading part of a key … still scans")
  - docs/runtime-dml.md (§ Batched FK actions, line ~420: the sentence naming this gap)
----
# Memory module: multi-value `IN` on a leading index prefix seeks one group per value

Split from plan ticket `fk-batch-multi-key-match-seeks` (arm 1). Arm 2 (OR of whole-key conjunctions) is `or-of-key-tuples-seek`, which builds on this ticket's runtime.

## Problem

`delete from c1 where a in (?, …)` where `c1.a` is indexed only as the first column of `index (a, z)` plans as `INDEX SCAN … USING _primary_` (full scan, `IN` as residual); `a = ?` on the same index seeks. Measured in the review of `fk-cascade-actions-batch-per-statement`: parent of 4,000 rows, child of 40,000 rows (10 per parent) indexed only on `(a, z)`, `delete from p1 where a < 1000` with `on delete cascade` takes 1,747 ms batched vs 798 ms as 1,000 single-row deletes; with a single-column index on `a` the batched delete takes ~156 ms.

Cause: `MemoryTableModule.evaluateIndexAccess` returns a prefix seek only when the prefix is single-valued (`!equalityMatches.isMultiSeek`), because the scan layer's multi-seek treats each seek key as a whole key (`tree.get` for the primary key, `primaryKeysOf` for a secondary index). The store module already serves a multi-value prefix on a secondary index as a multi-seek of prefix groups (`tryIndexAccessPlan` in `quereus-store/src/common/store-module-access-plan.ts`), so the access-path rule already handles `seekColumnIndexes` shorter than the index: it emits `plan=5` with `seekWidth = seekColumnIndexes.length`.

## Design

### Planning (`evaluateIndexAccess`)

- **Equality-only prefix arm**: drop the `!equalityMatches.isMultiSeek` gate. For a multi-value prefix return a multi-seek plan: `seekColumns` = the prefix columns, `setIsSet(false)`, explanation `Index prefix multi-seek(<inCardinality>) on <index>`, rows `min(estimatedTableSize, inCardinality × estimateEqualityPrefixRows(prefix))`, cost from `eqMatch(rows)` (the walk visits every matched row, as the existing single-valued prefix arm prices it). Keep the single-valued prefix arm exactly as it is.
- **Prefix-range arm**: skip it when `equalityMatches.isMultiSeek`, so `a in (1, 2) and b > 15` over `(a, b)` takes the prefix multi-seek on `a` and leaves `b > 15` unclaimed (residual) instead of advertising a range scan the rule then declines to a full scan. This is what the store module does for the same reason (its `tryIndexAccessPlan` comment: "A multi-value prefix is EXCLUDED"). Rewrite the arm's `NOTE:` accordingly.
- Replace the "Equality on leading columns only" `NOTE:` (which names this ticket) with a short description of the new behaviour.
- Ordering: no change intended. `buildMonotonicAdvertisement` already returns nothing when a handled filter is multi-valued, and `collectEqualityBoundColumns` already refuses to count a multi-valued `IN` as pinning its column. Confirm `adjustPlanForOrdering` makes no ordering claim for the new plan by inspection.
- A runtime-valued `IN` set (`PredicateConstraint.runtimeSet`, from `rule-key-set-seek`) on the leading column of a composite index is now claimed too. `claimedIndex` accepts a one-column `seekColumnIndexes`, and the key-set seek node delivers `plan=5` with `seekWidth` omitted (= 1), so it reaches the same decode below. No change needed there; it is listed so the reviewer checks it.

### Decode (`scan-plan.ts`)

Add a `ScanPlan` field for a multi-seek whose keys are shorter than the scanned structure's key, e.g. `equalityPrefixKeys?: SqlValue[][]`, plus `equalityPrefixCollations` filled per position from the index columns as `collectEqualityPrefix` does. In the `isMultiSeekPlan` branch, when `seekWidth < indexSchema.columns.length`, fill `equalityPrefixKeys` (each key kept as an array, even at width 1) instead of `equalityKeys`. Whole-key multi-seeks keep today's `equalityKeys` path unchanged.

### Scan (`scan-layer.ts`, `plan-filter.ts`)

- `resolveScanComparators`: size the `equalityPrefix` comparators from `plan.equalityPrefix ?? plan.equalityPrefixKeys?.[0]`, so the comparators resolved once at the top of the scan already match the narrowed sub-plans.
- New arm in `scanLayerResolved`, beside the whole-key multi-seek arm: sort the prefix keys in the scanned structure's order (the primary-key comparator or the secondary index's `compareKeys`; both compare equal-length short tuples position by position, DESC columns folded), reversed for a backwards walk; skip a key with a NULL component; skip a key that compares equal to the previous kept key; then for each key recurse with `{ ...plan, equalityPrefixKeys: undefined, equalityPrefix: key }`. The existing prefix walk handles both directions (`walkStartKey`, `lastKeyOfSeekGroup`) and early termination (`walkIsExhausted`).
- Keep the primary-key dedup of yielded rows that the whole-key arm uses (a `Set` of encoded primary keys). After the equal-key skip it should never fire, but it is the safety net the whole-key arm already relies on.
- Apply the same skip-equal-adjacent-key step to the whole-key multi-seek arm: after sorting, two keys that compare equal under the structure comparator (`IN (5, 5)`, or NOCASE variants) name the same index entry, so seeking the second one is wasted work. `or-of-key-tuples-seek` will send padded and projected key lists where repeats are common, which is why this belongs here.

Row order: prefix groups visited in structure order, each walked in index order, is the structure order `quereus-isolation`'s merge requires (see docs/memory-table.md § "Multi-seek key order is sorted").

## Edge cases & interactions

- **NULL in a prefix key** (bound parameter, or a literal the rule did not drop) matches nothing: the new arm skips it, and the prefix walk also returns at once on a NULL prefix. Verify by a test (below).
- **Duplicate and collation-equal keys** (`a in (1, 1)`, NOCASE `'x'`/`'X'` on a NOCASE leading column): each group is walked once; the PK dedup is the backstop. Test.
- **Backwards walk** (`order by a desc, z desc` served by walking the index backwards, or a DESC index column): keys visited in reverse structure order, each group entered from its last key. Test one descending case.
- **Composite primary key prefix**: `where k1 in (…)` on a table with `primary key (k1, k2)` and no secondary index now seeks the primary tree by prefix. Same code path; covered by inspection plus one logic case.
- **Width-1 prefix on a composite index**: the decoded key must stay a one-element array (`keyIsTuple` is true for the index); the whole-key decode's `key.length === 1 ? key[0] : key` unwrapping must not be applied. A type or an assertion at the decode seam covers it.
- **Prefix plus trailing equality** (`a in (1, 2) and b = 3` over `(a, b, c)`): `findEqualityMatches` counts both columns, the rule builds the 2-tuple cross product, the decode gets width 2 over a 3-column index. By inspection.
- **Collation**: the prefix equalities are already filtered by `equalityServesKeyColumn`; the rule's collation cover re-checks. The prefix comparators come from the index columns' collations, as `collectEqualityPrefix` does. No new rule.
- **Isolation layer**: an overlay read uses the same memory scan path, so the overlay's prefix groups are walked the same way; the recent `isolation-secondary-read-seeks-overlay-index` work routes secondary reads through an overlay index — run the isolation package tests.
- **Store module**: unaffected (it has its own runtime). `yarn test:store` is not required for this ticket; the logic tests added here also run under the store in CI and the store already serves this shape on secondary indexes. Its primary-key prefix `IN` still scans (backlog `feat-store-primary-key-prefix-in-list-seek`); if a new logic case asserts a plan shape, make it a result-only assertion so it holds on both modules.
- **Cost competition**: the new plan must beat the `_primary_` full scan for the ticket's shape (512 keys × 10 rows over 40,000) and lose to a single-column index on `a` when one exists. Check with EXPLAIN on the reproduction below.

## Tests

- Logic test in `07.9.1-in-value-list-composite-index.sqllogic`: a table with `index (a, z)` only; `where a in (1, 2, 2, null)` returns the right rows (duplicates and NULL); a descending-order variant; a composite primary key prefix `where k1 in (…)`. Results only.
- One plan assertion (in `test/optimizer/`, beside `in-multiseek-incount.spec.ts` or `composite-prefix-range.spec.ts`) that `a in (?, ?)` over `index (a, z)` on the memory module plans an index seek on that index, not a scan, and that `a in (1, 2) and b > 15` over `(a, b)` seeks rather than scans. This pins the branching in `evaluateIndexAccess`.

## Reproduction / acceptance

Build (`yarn build`), then on the memory module: parent `p1(a integer primary key)` with 4,000 rows, child `c1(id integer primary key, a integer references p1(a) on delete cascade, z integer)` with 40,000 rows (10 per parent) and `create index c1_az on c1(a, z)`; time `delete from p1 where a < 1000`. Before: ~1,750 ms. Expected after: close to the ~156 ms measured with a single-column index on `a`. Record the number in the review handoff.

## TODO

- Planning: multi-value prefix arm in `evaluateIndexAccess`; skip the prefix-range arm for a multi-value prefix; rewrite both `NOTE:`s.
- Decode: `equalityPrefixKeys` (+ collations) in `scan-plan.ts` when `seekWidth` is narrower than the index.
- Scan: comparator sizing in `resolveScanComparators`; prefix multi-seek arm in `scanLayerResolved`; equal-adjacent-key skip in both multi-seek arms.
- Tests: the logic cases and the one plan assertion above.
- Docs: docs/memory-table.md § Current Limitations (the prefix `IN` now seeks; the multi-seek ordering bullet covers prefix groups); docs/runtime-dml.md § Batched FK actions (drop the "scanned … once per chunk" clause for a composite index leading with the child column; keep the reference to the composite-key gap as `or-of-key-tuples-seek`).
- `fk-statement-batch.ts`: trim the `batchedKeyMatch` `NOTE:` to the composite (OR) half and point it at `or-of-key-tuples-seek`.
- Run `yarn build`, `yarn test`, `yarn lint` (quereus package); measure the reproduction.
