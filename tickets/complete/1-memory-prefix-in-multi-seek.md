description: On the in-memory table module, a query matching a list of values against the leading column(s) of a multi-column index now looks each value up in the index instead of reading the whole table. This stops the bulk foreign-key delete path from scanning child tables that are indexed only through a multi-column index.
architecture: docs/memory-table.md
files:
  - packages/quereus/src/vtab/memory/module.ts (`prefixMultiSeekPlan`, `evaluateIndexAccess`)
  - packages/quereus/src/vtab/memory/layer/scan-plan.ts (`ScanPlan.equalityPrefixKeys`, `groupSeekArgs`, multi-seek decode)
  - packages/quereus/src/vtab/memory/layer/scan-layer.ts (`seekKeysInWalkOrder`, `structureKeyComparator`, `scanEachRowOnce`, the two multi-seek arms of `scanLayerResolved`)
  - packages/quereus/src/vtab/memory/layer/plan-filter.ts (`resolveScanComparators`)
  - packages/quereus/src/planner/nodes/key-set-semi-join-node.ts (`seekPreservesTargetOrder` comment)
  - packages/quereus/src/runtime/fk-statement-batch.ts (`batchedKeyMatch` NOTE)
  - packages/quereus/test/logic/07.9.1-in-value-list-composite-index.sqllogic
  - packages/quereus/test/optimizer/in-multiseek-incount.spec.ts
  - packages/quereus/test/vtab/scan-layer-descending.spec.ts
  - packages/quereus/test/vtab/runtime-key-set-protocol.spec.ts
  - docs/memory-table.md, docs/runtime-dml.md
----
# Complete: memory module multi-value `IN` on a leading index prefix seeks one group per value

Split from plan ticket `fk-batch-multi-key-match-seeks` (arm 1). Arm 2, an OR of whole-key conjunctions, is `or-of-key-tuples-seek`, which builds on this runtime.

## What shipped

Landed in `ticket(implement): memory-prefix-in-multi-seek`.

- **Planning.** `where a in (…)` over `index (a, z)` (or over the leading columns of a composite primary key, or `a = 1 and b in (…)` over `(a, b, c)`) now plans as an `IndexSeek` with a `plan=5` multi-seek whose `seekWidth` is narrower than the index. `prefixMultiSeekPlan` prices it as `eqMatch(max(rows, n))`, with rows = `min(tableSize, n × perPrefixRows)`. The prefix-range arm now skips a multi-value prefix, so a trailing range (`and b > 15`) stays a residual filter instead of being advertised as a range plan the access-path rule would then decline to a full scan.
- **Decode.** A multi-seek with `seekWidth` below the index column count decodes to `ScanPlan.equalityPrefixKeys` (always tuples) plus the index columns' collations.
- **Scan.** `seekKeysInWalkOrder` drops NULL-bearing keys, sorts under the structure's own comparator (reversed for a backwards walk), and drops keys equal to their predecessor. Each prefix key then runs through the existing prefix walk. `scanEachRowOnce` keeps the primary-key dedup as a backstop for both multi-seek arms.
- **Runtime key sets.** `rule-key-set-seek` now fires for `a in (select …)` against a composite index led by `a`. Before, the module declined.
- Measured by the implementer: the 40,000-row cascade delete from the plan ticket went from about 1,750 ms to 200 ms with only the composite index.

## Review findings

**Checked, by reading and running:**

- **Decode is safe for every `plan=5` producer.** I read the three emitters in `rule-select-access-path.ts` (single-column, literal cross-product, dynamic cross-product) and `stampMultiSeek` for key sets. All of them set `seekWidth` to the number of seek columns, or leave it out when there is one. So `seekWidth < index columns` happens only when the module claimed fewer columns than the index has, which before this change only meant "decline". `resolveIndexSchema('primary')` reads `primaryKeyDefinition`, which is non-optional on `TableSchema`, so the new `indexSchema.columns.length` read cannot throw.
- **Comparators on prefix keys.** The composite secondary-index `compareKeys` (`vtab/memory/index.ts`) and the composite primary-key comparator (`utils/primary-key.ts`) both compare position by position and stop at the shorter tuple. So sorting and deduplicating equal-width prefix keys is exact.
- **Equal-key skip on the whole-key arm** (raised in the handoff). The tree locates entries with the same comparator that the skip uses. Two keys that compare equal therefore seek the identical entry set, for any typed comparator (JSON, TIMESPAN, mixed numeric). The skip cannot drop a row. The primary-key dedup stays as a backstop for keys passed through unsorted for an unknown index.
- **Other `ScanPlan` consumers.** `planAppliesToKey` and the walk helpers only ever see the narrowed per-key plan. The other `equalityPrefix` producers (materialized views, the layer manager's delete-by-prefix) build `ScanPlan`s directly and never set `equalityPrefixKeys`.
- **Isolation.** `planOverlayIndexSeeks` (`quereus-isolation/src/overlay-seek.ts`) already turns per-column EQ sets on a leading prefix into overlay seeks. The window matcher reads them as IN sets. No change needed.
- **Cost.** `max(rows, n)` is reasonable: it only takes effect past the table-size clamp, where it matches the whole-key multi-seek's per-key price. A single-column index on the same column still wins, since whole-key multi-seeks price per key and not per row. That matches the implementer's measurement (167 ms against 200 ms). The cost saturates at about 10 keys on an un-analyzed table, which is the clamp already documented in `docs/optimizer-costing.md` and tracked by `feat-memory-backend-sizes-itself`. That is not a new finding.
- **Ordering claims.** No new claim is made. The existing bare primary-key ordering post-pass now also covers a prefix multi-seek on a composite primary key. It holds, because sorted groups each walked in PK order are PK order. `seekPreservesTargetOrder` stays conservative for composite indexes. Its comment is now a `NOTE:`.
- **Scratch runs against source**, all correct:
  - `index (a desc, z)` with `a in (1, 3)`: groups come in index order (3, then 1).
  - The same query inside an open transaction with a pending insert, delete and update: the pending changes are reflected, and rollback restores the old rows.
  - A composite primary key `(k1 desc, k2)` with `k1 in (1, 3)`.
  - `a = 1 and b in (3, 1)` and `a in (1, 2) and b in (1, 3) and c > 0` over `(a, b, c)`.
  - A runtime key set containing a duplicate and a NULL.
- **Docs.** `docs/memory-table.md` (Current Limitations; multi-seek key order) and `docs/runtime-dml.md` (Batched FK actions) are updated and accurate. I also checked `docs/optimizer.md` § seek encodings ("the built-in modules decline that arm and keep the `IN` multi-seek with `b` residual"), which is now true of the memory module too, and the runtime-set section of `docs/module-authoring.md`. Neither needed changes. A grep for stale references (`orderSeekKeys`, "whole keys only", `fk-batch-multi-key-match-seeks`) found nothing.
- **Tests.** Each added or changed test pins a branch with real logic: the two `evaluateIndexAccess` arms, the group sort / NULL / repeat skip and backwards entry in the scan layer, the reversed claim in the runtime-key-set protocol, and the result-only logic cases. None restates the implementation or tests a mock. I kept them all and added none.

**Found:**

- **Major:** none.
- **Minor:** none needed fixing. `module.ts` is now 1,491 lines (`wc -l`; 1,464 before). The oversize is already tracked by `debt-oversized-source-files`.
- **Tripwires:** none new. The implementer's three `NOTE:`s are well placed and I kept them: per-row primary-key encoding in `scanEachRowOnce`, whole-group walk under a trailing range in `evaluateIndexAccess`, and the conservative composite clause in `seekPreservesTargetOrder`.
- **Known gap, accepted:** a backwards prefix multi-seek cannot be reached from SQL today, because no ordering is claimed for a multi-value IN. It is covered only by the direct `scanLayer` test. That is enough until something claims that ordering.

**Validation:**

- `yarn workspace @quereus/quereus run lint` is clean.
- `yarn test` passes in every workspace (quereus: 11,207 passing, 23 pending).
- `node test-runner.mjs --store --grep 07.9.1` passes, so the new logic cases also hold on the LevelDB store.
