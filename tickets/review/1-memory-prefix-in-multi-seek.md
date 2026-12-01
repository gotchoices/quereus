description: On the in-memory table module, a query matching a list of values against the leading column(s) of a multi-column index now looks each value up in the index instead of reading the whole table. This makes the bulk foreign-key delete path stop scanning child tables that are indexed only through a multi-column index. Review the change.
architecture: docs/memory-table.md
files:
  - packages/quereus/src/vtab/memory/module.ts (`prefixMultiSeekPlan`, `evaluateIndexAccess`: prefix-range arm now skips a multi-value prefix; equality-only prefix arm branches on `isMultiSeek`)
  - packages/quereus/src/vtab/memory/layer/scan-plan.ts (`ScanPlan.equalityPrefixKeys`, `groupSeekArgs`, the `isMultiSeekPlan` decode)
  - packages/quereus/src/vtab/memory/layer/scan-layer.ts (`seekKeysInWalkOrder` replaces `orderSeekKeys`, `structureKeyComparator`, `scanEachRowOnce`, the two multi-seek arms in `scanLayerResolved`)
  - packages/quereus/src/vtab/memory/layer/plan-filter.ts (`resolveScanComparators` sizes prefix comparators from `equalityPrefixKeys[0]` too)
  - packages/quereus/src/planner/nodes/key-set-semi-join-node.ts (`seekPreservesTargetOrder` comment only)
  - packages/quereus/src/runtime/fk-statement-batch.ts (`batchedKeyMatch` NOTE trimmed to the composite half)
  - packages/quereus/test/logic/07.9.1-in-value-list-composite-index.sqllogic
  - packages/quereus/test/optimizer/in-multiseek-incount.spec.ts
  - packages/quereus/test/vtab/scan-layer-descending.spec.ts
  - packages/quereus/test/vtab/runtime-key-set-protocol.spec.ts
  - docs/memory-table.md (§ Current Limitations; § "Multi-seek key order is sorted")
  - docs/runtime-dml.md (§ Batched FK actions)
----
# Review: memory module multi-value `IN` on a leading index prefix seeks one group per value

Split from plan ticket `fk-batch-multi-key-match-seeks` (arm 1). Arm 2 (an OR of whole-key conjunctions) is `or-of-key-tuples-seek`, which builds on this runtime.

## What changed

Before: `where a in (…)` with `a` indexed only as the first column of `index (a, z)` planned as a full scan with the `IN` as a residual filter, because the memory module's multi-seek treated every seek key as a whole key.

**Planning (`module.ts`).** The equality-only prefix arm of `evaluateIndexAccess` now also handles a multi-value prefix via `prefixMultiSeekPlan`: seek columns = the prefix columns, `isSet: false`, explanation `Index prefix multi-seek(<n>) on <index>`, rows `min(tableSize, n × estimateEqualityPrefixRows(prefix))`. Cost is `eqMatch(max(rows, n))`. The `max` is my addition to the ticket's `eqMatch(rows)`: once `rows` is clamped at table size (thousands of keys), per-row pricing would undercut a whole-key multi-seek over the same keys, which `eqMatch(inCardinality)` prices per key. It changes nothing below the clamp. The prefix-range arm now requires `!isMultiSeek`, so `a in (1, 2) and b > 15` over `(a, b)` becomes a prefix multi-seek on `a` with `b > 15` left as a residual filter, not a range plan the rule would then decline to a full scan. Both old `NOTE:`s were rewritten. A new tripwire `NOTE:` says the trailing range now filters each whole group.

**Decode (`scan-plan.ts`).** In a `plan=5` multi-seek with `seekWidth < index column count`, the args become `equalityPrefixKeys: SqlValue[][]`, always tuples even at width 1, with `equalityPrefixCollations` filled from the index columns. Whole-key multi-seeks decode as before.

**Scan (`scan-layer.ts`).** A new arm sits beside the whole-key arm and shares two helpers with it:
- `seekKeysInWalkOrder` drops keys with a NULL component, sorts the rest under the structure's comparator (reversed for a backwards walk), and drops any key that compares equal to the one before it. The equal-key skip is new for the whole-key arm too (`IN (5, 5)`, NOCASE variants).
- `scanEachRowOnce` keeps the existing primary-key dedup as a backstop.

Each prefix key runs as `{ ...plan, equalityPrefix: key }` through the existing prefix walk (`walkStartKey` / `lastKeyOfSeekGroup` / `walkIsExhausted`). `resolveScanComparators` sizes the prefix comparators from `equalityPrefixKeys[0]` when there is no `equalityPrefix`.

**Ordering: no new claims.** `adjustPlanForOrdering` refuses a multi-value IN on an ordering column (`usesMultiInOnOrderedCol`). `collectEqualityBoundColumns` doesn't treat a multi-valued `IN` as pinning its column, so `where a in (…) order by z` over `(a, z)` makes no claim. `buildMonotonicAdvertisement` returns nothing. One existing claim also covers the new plan, and it holds: the bare primary-key ordering post-pass in `findBestAccessPlan` advertises PK order for any plan on `_primary_` when there is no ORDER BY, so it now covers a prefix multi-seek on a composite primary key. Sorted prefix groups, each walked in PK order, are PK order. The whole-key PK multi-seek already relied on the same reasoning.

**Runtime key sets.** `rule-key-set-seek` now fires for `a in (select …)` against a composite index that leads with `a`. The module claims one seek column, `claimedIndex` accepts it, and `stampMultiSeek` sends `plan=5` with no `seekWidth`, which the new decode reads as a prefix multi-seek. I checked this end to end with a scratch script: 2,000-row `ct` with `by_ab(a, b)`, `a in (select x from k)`. The plan shows `KEY SET SEMI JOIN … via by_ab`, and it returns the correct 30 rows in `order by id` order. `seekPreservesTargetOrder` still refuses composite indexes. That is conservative but correct, and its comment now says so as a `NOTE:`.

**Isolation layer.** No change needed. `planOverlayIndexSeeks` already turns a narrower `multiSeek` into one overlay prefix seek per leading value, and `buildConstraintMatcher` reads the per-column EQ values as an IN set.

## Measurement (the ticket's reproduction, memory module)

Setup: parent `p1` with 4,000 rows; child `c1` with 40,000 rows, 10 per parent, `on delete cascade`, indexed on `(a, z)` only. `delete from p1 where a < 1000`:
- **After, with only `(a, z)`:** 200 ms. The plan shows `INDEX SEEK c1 USING c1_az`.
- **With a single-column index on `a` added:** 167 ms. The planner picks `c1_a`, so a single-column index still beats the composite prefix.
- **Before:** about 1,750 ms, as the ticket recorded. I did not re-measure "before" on this machine.

Measured with `node --import ./packages/quereus/register.mjs` running a scratch script (source TS, not `dist`).

## Tests added or changed

- `07.9.1-in-value-list-composite-index.sqllogic`, results only, so they also hold under the store:
  - literal and parameter-bound `a in (1, 2, 2, null)` over `index (a, z)` with a NULL row (the bound form reaches the runtime NULL and duplicate skip);
  - `a in (1, 2) and z > 15`, where the trailing range is a residual filter;
  - `order by a desc, z desc`;
  - NOCASE `a in ('x', 'X')`, which walks one group;
  - composite primary key `k1 in (3, 1)`.
- `in-multiseek-incount.spec.ts`: one plan assertion. `a IN (?, ?)` and `a IN (1, 2) AND b > 15` over `idx_ab(a, b)` both plan one IndexSeek on `idx_ab` with `inCount=2`. This pins both branches in `evaluateIndexAccess`.
- `scan-layer-descending.spec.ts`: one scan-layer test. `equalityPrefixKeys: [[2], [1], [null], [2]]` on `idx_kr(k, r)`, forward and backward, gives exact row order. This pins the group sort, the NULL and repeat skip, and entering each group from its far end on a backwards walk.
- `runtime-key-set-protocol.spec.ts`: the test "does not seek a composite index from a leading-column runtime set alone" pinned the old behaviour. It is rewritten to assert the new claim (handled, `by_ab`, seek columns `[1]`), keeping its runtime-set/literal parity check.

Validation: `yarn build` passes, `yarn test` passes in every workspace (quereus: 11,207 passing), and `yarn workspace @quereus/quereus run lint` passes. I did not run `yarn test:store`, as the ticket said it was not required.

## Known gaps / things to look at

- **Backwards prefix multi-seek is unreachable from SQL today.** The memory module never claims ordering for a multi-value IN, and the key-set rewrite asks the module with no required ordering, so its stamped descriptor carries no reverse flag. The descending path is covered only by the direct `scanLayer` test. The ticket's "descending variant" logic case runs forward plus a Sort.
- **Equal-key skip on the whole-key arm** is a behaviour change on a hot path. Results can't change (the PK dedup gave the same rows), but check that `compare(prev, key) === 0` is right for every comparator the structure uses, including typed ones such as JSON and TIMESPAN.
- **Cost:** check the `max(rows, inCardinality)` deviation (above). Also, a multi-seek prefix on an un-analyzed table saturates at 1,000 rows from about 10 keys up (cost 300.5), against a full scan at 1,000. That is a clear win at the default size, but the margin depends on `feat-memory-backend-sizes-itself`.
- **Per-row PK encoding** in `scanEachRowOnce` is now paid on every row of every prefix group. Parked as a tripwire `NOTE:` there, since disjoint groups make the seen-set skippable for the prefix arm.
- `tickets/.garden-report.md` shows as modified in the working tree. That change is not mine; I left it alone.
