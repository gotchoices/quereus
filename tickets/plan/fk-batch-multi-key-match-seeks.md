description: When a delete removes many parent rows, the engine now updates their child rows in a few large statements that match a whole list of keys. Two shapes of that key list are read by scanning the entire child table instead of looking the keys up in its index, which can make the batched statement slower than the old one-row-at-a-time path. Teach the planner to look those keys up through the index.
architecture: docs/runtime-dml.md#batched-fk-actions
files:
  - packages/quereus/src/vtab/memory/module.ts (`evaluateIndexAccess`: the "Equality on leading columns only" arm and its prefix `NOTE:` — a multi-value `IN` on a leading index column plans as a scan)
  - packages/quereus/src/vtab/memory/layer/scan-plan.ts (multi-seek decoding: `inCount`, `seekWidth`, `equalityKeys`)
  - packages/quereus/src/planner/analysis/constraint-extractor.ts (OR handling, ~line 260: collapses `a = ? or a = ?` into an `IN`, but not an OR of multi-column conjunctions)
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts (the composite multi-seek arm builds a cross product of per-column `IN` values)
  - packages/quereus/src/runtime/fk-statement-batch.ts (`batchedKeyMatch`, `actionKeysPerStatement`: the consumers, with a `NOTE:` naming this ticket)
----
# Multi-key FK match shapes the planner serves with a scan

The per-statement foreign-key batches (`runtime/fk-statement-batch.ts`, docs/runtime-dml.md § Batched FK actions and § Batched RESTRICT) match a list of parent keys against the child table in one statement. Two of the shapes they emit get a full scan of the child on the memory module. Found in the review of `fk-cascade-actions-batch-per-statement`; measured with the built package on the memory module.

## Arm 1 — one-column `IN` on the leading column of a composite index

`delete from c1 where a in (?, …)` where `c1.a` is indexed only as the first column of `index (a, z)` plans as `INDEX SCAN … USING _primary_`; `a = ?` on the same index plans as `INDEX SEEK`. A single-column index on `a` seeks for the `IN` form. Cause: `MemoryTableModule.evaluateIndexAccess` keeps a multi-value `IN` in a partial prefix as a scan, because the scan layer's multi-seek assumes whole keys (the `NOTE:` there says to teach the multi-seek to walk each key as a prefix group "if per-group `IN` lookups show up as slow"). The FK action batch has now made that shape a hot path.

Measured: parent with 4,000 rows, child with 40,000 rows (10 per parent) referencing it by a one-column `on delete cascade` key, indexed only as `(a, z)`. `delete from p1 where a < 1000` (batched, two child statements): 1,747 ms. 1,000 single-row parent deletes on the same data (one key per child statement, which seeks): 798 ms. With a single-column index on `a` the batched delete takes ~156 ms.

Expected: a multi-value `IN` (literal list or bound parameters) on the leading column(s) of an index seeks one prefix group per value, as the store module's secondary-index multi-seek already does for a seek narrower than its index (see backlog `feat-store-primary-key-prefix-in-list-seek` for the store's primary-key counterpart).

## Arm 2 — OR of full-key conjunctions

`delete from c where (a = ? and b = ?) or (a = ? and b = ?) …` with `index c_ab (a, b)` plans as a full scan with the OR as a residual, testing every term per row. `a in (…) and b in (…)` does seek, but as the cross product of the two lists, which matches pairs that are not keys and grows as the square of the list.

Measured: composite `on delete cascade` key, child of 40,000 rows indexed on `(a, b)`, `delete from p where a < 1000` with the batch sending up to 512 keys per OR statement: 20,220 ms. The review changed the action batch to send composite keys one per statement (`actionKeysPerStatement`), which seeks: 255 ms. The RESTRICT batch (`flushParentRestrictBatch`) still sends composite keys as a 500-term OR; on an unindexed child that is one scan per chunk instead of one per row (a win), on an indexed child it is a scan instead of 500 seeks (a loss).

Expected: an OR whose every branch is a conjunction of equalities pinning the same set of index columns (with the collation rules `constraint-extractor.ts` already applies to the one-column collapse) is served as a composite multi-seek over exactly those tuples, deduplicated, with no cross product. Once it is, `actionKeysPerStatement` can return the one-column limit for composite keys too, and the RESTRICT batch's composite probe stops regressing on indexed children.

## Use cases

- Bulk delete of parents whose children are indexed by a composite index that leads with the FK column (common when the child's natural ordering is `(parent, position)`).
- Bulk delete/update of parents referenced through a composite key.
- User queries of either shape benefit the same way; nothing here is FK-specific in the planner.
