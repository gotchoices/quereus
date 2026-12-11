---
description: When a query pins the leading columns of an index with equality tests and puts a range on the next column, the planner refuses to use the index if a pinned column is stored case-insensitively or ignoring trailing spaces, so the query reads the whole table and, with some storage modules, returns rows in the wrong order. Make the planner treat the pinned columns as the equality tests they are.
files:
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts   # moduleSeekCover 663-691; equality arm cover 761-769 and finishSeek 785-786; prefix-range arm 918-1010 (cover block 954-967, seek return 999-1008); range arm 1042; OR_RANGE arm 1100-1105; legacy arms 1238-1243, 1273, 1300; CollationCover doc 1799-1812; ConsumedConstraint 1814-1820; orderingClaimSurvivesCollation doc 1865-1899 and body 1900-1923; classifyConstraintCover 1970-2012; classifyCollationCover 2014-2060
  - packages/quereus/src/vtab/best-access-plan.ts                           # EqualityPrefix.collationsExact 257-261; resolveEqualityPrefix 281-302; rangeServesKeyColumn doc 335-341; honorsCollatedRangeBounds doc 593-613
  - packages/quereus/src/vtab/memory/module.ts                              # evaluateIndexAccess prefix-range arm 907-953 (gate 918-924); findEqualityMatches 1035-1049
  - packages/quereus-store/src/common/store-module-access-plan.ts           # EqualityPins doc 471-474; pkPrefixPlan doc 943-953, comment 985-986, gate 991; tryIndexAccessPlan doc 1399-1410, destructure 1472-1477, comment 1491-1496, gate 1500
  - packages/quereus/src/vtab/memory/layer/scan-plan.ts                     # read only: prefix-range plan 374-388, collectEqualityPrefix 226-246
  - packages/quereus/src/vtab/memory/layer/plan-filter.ts                   # read only: comparators 70-101, prefix check 132-136
  - packages/quereus/src/vtab/memory/layer/scan-layer.ts                    # read only: seekStartKey 216-224, lastKeyOfSeekGroup 281-298, walkIsExhausted 360-373
  - packages/quereus-store/src/common/store-table-scan.ts                   # read only: pkPrefixWindow 312-331, buildPKRangeBounds 375-386, analyzeIndexAccess 476-574, buildPrefixRangeWindow 624-655, resolveFilterCollations 1322-1340
  - packages/quereus-isolation/src/isolation-module.ts                      # read only: getBestAccessPlan 969-990 forwards the plan
  - packages/quereus-isolation/src/isolated-table.ts                        # read only: buildConstraintMatcher 880-961, constraintComparator 1074-1085, buildMergeConfig 1157-1204
  - docs/module-authoring.md                                                # lines 179 and 182
  - docs/optimizer-rules.md                                                 # line 17, the ruleSelectAccessPath entry
  - packages/quereus/test/optimizer/range-seek-collation-bounds.spec.ts     # new cases beside the describe at 159-220
  - packages/quereus/test/vtab/_collation-blind-memory-module.ts            # existing test module, reused
  - packages/quereus/test/vtab/memory-access-plan-collation.spec.ts         # case at 65-81 changes expectation
  - packages/quereus/test/vtab/module-seek-filters.spec.ts                  # case at 122-131 must keep passing unchanged
  - packages/quereus-store/test/access-plan-predicate-collation.spec.ts     # case at 72-76 changes expectation
  - packages/quereus-store/test/isolated-store.spec.ts                      # new case in the describe at 503-545
difficulty: medium
---

# Judge a prefix-range seek's prefix equalities as equalities

Filed from the lamina board (`feat-collated-pk-planner-equality-seek`).

## Terms

A **prefix-range seek** is an index seek with an equality on each leading key column (the prefix) and a lower and/or upper bound on the next key column (the trailing bound), for example `where k = 'ALICE' and g > 1` over an index on `(k, g)`.

The **collation cover** is the check in `rule-select-access-path.ts` that decides whether an index seek can stand in for a predicate when the predicate compares under one collation and the index key column is stored under another. `classifyConstraintCover` answers one of three values per constraint: `MATCH` (the seek returns exactly the predicate's rows), `COARSER_SAFE` (the seek returns a superset, so the predicate is re-applied in a `Filter` above the seek), `MISMATCH_UNSAFE` (the seek could miss rows, so the planner declines to a sequential scan with the consumed constraints in a `Filter`). It has two rules. The **equality rule**: equal collations are `MATCH`; a BINARY predicate over a non-BINARY key column is `COARSER_SAFE`; anything else is `MISMATCH_UNSAFE`. The **range rule**: `MATCH` only when the collations are equal and either both are BINARY or the module sets `honorsCollatedRangeBounds` on its access plan; anything else is `MISMATCH_UNSAFE`.

`honorsCollatedRangeBounds` ("the flag" below) is a module's statement that it compares range bounds, and stops its walk, under the index column's collation. The memory module and the store module set it. Lamina does not.

## What is wrong

The prefix-range arm of `selectPhysicalNodeFromPlan` (lines 918-1010) runs one cover check over the prefix equalities and the trailing bounds together, with the range rule for all of them (line 961, `classifyCollationCover(coverConstraints, false, …)`). So a prefix equality on a NOCASE or RTRIM key column is `MISMATCH_UNSAFE` unless the module sets the flag and the predicate's collation equals the column's, and the arm declines to a sequential scan.

Two consequences, both measured on the current code with scratch specs (not in the repo):

- A module that does not set the flag loses the seek. Over `create table t (k text collate nocase, g integer, primary key (k, g))`, with the memory module wrapped so its plans omit the flag, `select k, g from t where k = 'ALICE' and g > 1` plans `Filter (k = 'ALICE' and g > 1)` over `SeqScan`. This is the plan lamina reported.
- The same module returns rows in the wrong order when the query has an `order by` the index could serve. `select k, g from t where k = 'ALICE' and g > 1 order by g desc` plans the same `Filter` over `SeqScan` with no `Sort`, and returns `('ALICE',2), ('alice',3), ('ALICE',4), ('Alice',5)`, which is ascending. The cause: `orderingClaimSurvivesCollation` (line 1900) judges `=` and `IN` constraints by the equality rule, finds `MATCH`, and lets the `Sort` go; the arm then judges the same constraint by the range rule and builds an unordered scan. The `NOTE:` at lines 1891-1898 predicts this shape and says it was not reproduced. It is now.

Because the arm declines a BINARY prefix equality over a non-BINARY key column, the memory module and the store module both refuse to offer the prefix-range plan for that shape (`collationsExact`, memory `module.ts:923`, store `store-module-access-plan.ts:991` and `:1500`). Today `select k, g from t where k = 'ALICE' collate binary and g > 1` on the stock memory module plans `Filter (g > 1)` over `Filter (k = 'ALICE' collate binary)` over an equality seek on `k` alone, so the bound on `g` is applied to every row of the group instead of narrowing the walk. The store plans the same shape.

## The design

One rule: the cover check derives the rule for each constraint from that constraint's operator. A constraint whose `op` is `=`, `IN` or `TUPLE_IN` takes the equality rule; every other operator takes the range rule. No call site passes a flag any more, so a call that lists equalities and bounds together cannot judge them all one way.

In `rule-select-access-path.ts`:

- Add `isEqualityOp(op: ConstraintOp): boolean`, true for `=`, `IN` and `TUPLE_IN`. `orderingClaimSurvivesCollation` (line 1912) calls it in place of its inline test, so the arm and the ordering check share one definition.
- Remove the `isEquality` parameter of `classifyCollationCover`. Inside its loop compute `isEquality = rule !== 'range' && isEqualityOp(constraint.op)` and pass that to `classifyConstraintCover`. `classifyConstraintCover` keeps its signature (it is exported and `rule-key-set-seek.ts:499` calls it with no constraint object).
- Add an optional field to `ConsumedConstraint`: `rule?: 'range'`, documented as "judge this constraint by the range rule although its operator is an equality". It can only make the check stricter: the range rule accepts a subset of what the equality rule accepts, and never answers `COARSER_SAFE`. There is no way to apply the equality rule to a range operator.
- `moduleSeekCover` (lines 679-691) sets `rule: 'range'` on every listed filter. This keeps its current behaviour, which is deliberate: its comment (lines 663-678) records as an accepted tradeoff that a module-listed equality takes the range rule, because the module compares the value inside an index the engine may not be able to describe. Do not change what that arm accepts.
- Every other call site drops the boolean argument (lines 761-769, 961, 1042, 1100-1105, 1238-1243, 1300). The audit table below shows that the derived value equals the value each of them passes today, except for the prefix equalities at line 961.
- In the prefix-range arm, keep the returned decision and, when it says to use the index, wrap the seek in a `Filter` when `cover.residual` is set. The equality arm does this with a local `finishSeek` (lines 785-786) and the legacy primary-key arm does it inline (line 1273); replace both and the new use with one small module-level helper, `withCoverResidual(tableRef, leaf, cover)`. The decline branch is unchanged: a sequential scan under a `Filter` of every consumed constraint. `stampSeekProvenance` (lines 538-554) already descends through that `Filter`, and the prefix constraints and bounds are already added to `consumed` (lines 940-942), so nothing else in the arm changes.

Resulting combination rule for the prefix-range arm: if any prefix equality (equality rule) or any trailing bound (range rule) is `MISMATCH_UNSAFE`, decline as today. Otherwise seek, and re-apply only the `COARSER_SAFE` prefix equalities above the seek.

With the arm accepting a BINARY prefix equality over a non-BINARY key column, the two bundled modules stop withholding the plan:

- Memory, `module.ts:923`: remove `equalityMatches.collationsExact &&` and the paragraph of the comment at lines 918-922 that explains it. Remove `collationsExact` from the return type and value of `findEqualityMatches` (lines 1038, 1047).
- Store, `store-module-access-plan.ts:991`: remove `prefix.collationsExact &&`. At line 1500 remove `prefixCollationsExact &&` and the `collationsExact: prefixCollationsExact` binding at line 1476. Keep the re-resolution at line 987 (it also yields the columns and seek-key count of the cut prefix).
- `best-access-plan.ts`: `EqualityPrefix.collationsExact` then has no reader. Delete the field (lines 257-261) and its computation in `resolveEqualityPrefix` (lines 289, 299, 301). `rangeServesKeyColumn` stays; both modules still call it for the trailing bound.

`honorsCollatedRangeBounds` keeps its meaning for range bounds, including the trailing bound of a prefix-range seek. It no longer has any bearing on a prefix equality.

## Why the seek is correct

Take an index whose key is `(k collate nocase, g)`. Its entries are ordered by `k` compared under NOCASE, then by `g`. A prefix equality on `k` with value `v` selects the rows whose `k` equals `v` under NOCASE; call that the group. The group is contiguous in the index and, inside it, rows are ordered by `g`. A bound on `g` selects a contiguous slice of the group.

- Predicate collation equals the key column's (`MATCH`): the group is exactly the predicate's rows, so the slice is exactly the answer.
- BINARY predicate over the NOCASE key column (`COARSER_SAFE`): two values that are byte-equal are equal under every collation, so every row the predicate accepts is in the group. The slice is a superset of the answer, and re-applying the BINARY equality above the seek removes the rest. The rows the predicate accepts are not adjacent inside the group. With rows `('alice',1), ('ALICE',2), ('alice',3), ('ALICE',4)` the group for `'ALICE'` is all four, in that order. The walk must therefore compare the prefix under NOCASE for its whole length; a walk that compared the prefix under BINARY would stop at `('alice',3)` and lose `('ALICE',4)`.
- Anything else (`MISMATCH_UNSAFE`), for example an RTRIM predicate over the NOCASE column: the predicate accepts `'ALICE '`, which is in a different group. Decline.

The trailing bound keeps the range rule because a bound compared under a different collation than the key column's selects rows that are not a contiguous slice.

Order: the group is ordered by `g`, forwards or backwards, and a `Filter` does not reorder rows. So a module's claim to deliver `order by g` over such a seek holds, which is what `orderingClaimSurvivesCollation` already assumes.

This argument needs one thing from the module: its prefix-range walk positions itself, matches rows, and stops, by comparing each prefix value under that key column's declared collation. That is the same obligation an equality seek on a leading part of the key already has, and the module cannot tell the two predicate collations apart: the `FilterInfo` it receives carries the column, the operator and the value of each constraint, and no collation (`makeIndexFilterInfo`, lines 101-125; the arm builds the constraint list at lines 969-991). A BINARY prefix equality therefore reaches the module as exactly the request a NOCASE one with the same literal does. Evidence per module:

- **Memory.** The prefix-range plan carries each prefix column's declared collation (`scan-plan.ts:374-388`, set at `:243`). The comparators are built from those names with the same construction as the tree's key comparator (`plan-filter.ts:70-101`). The row check (`plan-filter.ts:132-136`), the stop condition (`scan-layer.ts:360-373`) and the start of a backwards walk (`scan-layer.ts:281-298`) all use them. The start key is the prefix values plus the starting bound (`scan-layer.ts:216-224`) and is positioned by the tree, whose order is the key columns' collations. Measured: `where k = 'ALICE' and g > 1` over the table above returns `('ALICE',2), ('alice',3), ('ALICE',4), ('Alice',5)`, and with `order by g desc` the reverse; the same holds over a secondary index declared `(k desc, g desc)`.
- **Store.** The window is a byte range over keys encoded under each key column's key collation, for the primary key (`store-table-scan.ts:312-331`, `375-386`) and for a secondary index (`476-574`, `624-655`). Each fetched row is then re-checked against every pushed constraint under the column's declared collation, or the index column's (`resolveFilterCollations`, `1322-1340`). Neither step reads the predicate's collation. Measured against the built packages: the same query returns the same rows in the same two orders.
- **Isolation wrapper** (`quereus-isolation`), which is how lamina runs in production. `IsolationModule.getBestAccessPlan` returns the underlying module's plan unchanged (`isolation-module.ts:969-990`), so the flag and the prefix-range offer pass through. On a read with staged rows the wrapper re-applies the pushed constraints to its own staged rows under the index key column's collation (`buildConstraintMatcher`, `isolated-table.ts:880-961`, comparator at `1074-1085`), then merges the two streams by primary key, or by index key then primary key, under the same collations (`buildMergeConfig`, `1157-1204`). The wrapper sits below the seek node, so the engine's `Filter` applies to the merged stream. Measured against the built packages, with `('alice',1), ('ALICE',2), ('ALICE',4), ('bob',2)` committed and `('alice',3), ('Alice',5), ('ALICE',6), ('bob',9)` staged in an open transaction: `where k = 'ALICE' and g > 1` returns `('ALICE',2), ('alice',3), ('ALICE',4), ('Alice',5), ('ALICE',6)` over both the store and the memory module behind the wrapper, and the reverse with `order by g desc`.
- **Third-party modules.** The engine cannot observe how a module compares, so the obligation is written into the module contract (see *Docs*). This is a tightening of that contract. Today the flag's doc comment (`best-access-plan.ts:593-597`) lists positioning a prefix-range seek among the things the flag covers, so a module that does not set the flag may compare a prefix-range's prefix under BINARY and stay correct, because the arm declines every such plan. After this change a module that does not set the flag, offers a prefix-range plan over a non-BINARY prefix column, and compares the prefix under BINARY inside that walk loses rows, with no error. Accepted: the same module already has to compare under the key column's collation for an equality seek on the same column, the one known third-party module (lamina) withholds the plan today and asked for this change, and the alternative (requiring the flag for the prefix as well) would leave lamina's case unserved. State this contract change in the review handoff.

## Call-site audit

Every caller of `classifyCollationCover`, and the two direct callers of `classifyConstraintCover`. "Derived" is `isEqualityOp(op)`.

| Site | Arm | Operators of the constraints passed | Flag passed today | Same as derived? |
|---|---|---|---|---|
| `rule-select-access-path.ts:685` | module-listed seek (`moduleSeekCover`, also reached from `moduleSeekKeepsItsSeek`, line 1937) | `=`, single-value `IN`, `<`, `<=`, `>`, `>=` (`isModuleSeekFilterOp`, `best-access-plan.ts:891-894`) | `false` | No for `=` and `IN`, on purpose (accepted tradeoff, lines 674-677). Kept through `rule: 'range'`. |
| `:761` | index-aware, all seek columns pinned | `=`, `IN`, `TUPLE_IN` (`pickSeekEquality`, lines 1437-1446) | `true` | Yes |
| `:961` | index-aware, prefix-range | prefix: `=` or single-value `IN` (`findPrefixEq`, lines 730-732); bounds: `>`, `>=`, `<`, `<=` | `false` | No for the prefix. This is the defect. |
| `:1042` | index-aware, range on the leading seek column | `>`, `>=`, `<`, `<=` | `false` | Yes |
| `:1100` | index-aware, `OR_RANGE` | `OR_RANGE` | `false` | Yes |
| `:1238` | legacy primary key, all members pinned | `=` only (line 1205) | `true` | Yes |
| `:1300` | legacy primary key, range on the leading member | `>`, `>=`, `<`, `<=` | `false` | Yes |
| `:1920` | `orderingClaimSurvivesCollation` (calls `classifyConstraintCover`) | every operator except `IS NULL` / `IS NOT NULL` | `=`, `IN`, `TUPLE_IN` → `true` | It is the derivation |
| `rule-key-set-seek.ts:499` | key-set semi join (calls `classifyConstraintCover`) | none: a join equality with no constraint object | `true` | Not affected; keeps its literal argument |

No other arm has the defect. The legacy path (`selectPhysicalNodeLegacy`, lines 1190-1364) has only a whole-key equality arm and a leading-member range arm, and `rule-key-set-seek` seeks one leading column by equality; neither builds a prefix-range seek.

## Edge cases & interactions

- **Single-value `IN` as a prefix equality** (`k in ('ALICE') and g > 1`). `findPrefixEq` accepts it, its operator is `IN`, so it takes the equality rule like `=`. Measured today on the flagless module: scan plus filter. Verified by inspection; same path as `=`.
- **Multi-value `IN` on a prefix column.** Not a prefix equality (`findPrefixEq` requires one value), so the arm is not entered; both bundled modules keep their `isMultiSeek` gate and offer a prefix multi-seek with the bound as a residual. Unchanged. Verified by inspection and the existing case at `test/optimizer/in-multiseek-incount.spec.ts:158`.
- **Literal NULL prefix value.** Returns an empty result before the cover check (lines 949-952). Unchanged. Existing test at `in-multiseek-incount.spec.ts:211`.
- **One bound or both.** The cover lists whichever of the lower and upper bound exist; each takes the range rule. Verified by inspection.
- **Trailing bound on a non-BINARY key column.** With the flag and equal collations it is `MATCH` (existing test, `range-seek-collation-bounds.spec.ts:200-219`). Without the flag it is `MISMATCH_UNSAFE` and the arm declines whatever the prefix is: measured today, `where a = 1 and n > 'banana'` over `(a integer, n text collate nocase)` on the flagless module plans a scan plus filter. Unchanged. Verified by inspection: bounds still take the range rule.
- **Descending key columns.** Direction decides where the walk starts and stops on the bound column, not how the prefix is compared (`seeksFromUpper`, `scan-layer.ts:194-199`). Measured for a matched prefix over `(k desc, g desc)`. Verified by inspection.
- **Parameter in the prefix** (`k = ? and g > ?`). The seek key is the parameter expression; a NULL bound at run time matches nothing in the memory walk (`plan-filter.ts:126`, `scan-layer.ts:445`), measured. A parameter under an explicit collation (`k = ? collate binary`) is not extracted as a constraint today, so that form does not reach the arm. Verified by inspection.
- **`order by` served by the seek.** After the change the arm and `orderingClaimSurvivesCollation` judge a prefix equality by the same rule, so the wrong-order result described above cannot arise from the prefix. Verified by the flagless-module test below. Do not write a comment claiming the two now agree for every shape: the arm picks the first bound on any column the module claimed a filter on, while the ordering check reads each bound's own claimed flag, and that difference belongs to the backlog ticket `bug-seek-argument-taken-from-constraint-module-did-not-handle`.
- **Index the engine cannot resolve, or a key column its descriptor does not list.** The lookup answers `undefined`. A trailing bound is then `MISMATCH_UNSAFE` (line 1988), and the arm always has at least one bound, so an unresolvable index always declines, as today. If only a prefix column is missing from a resolved descriptor, a BINARY prefix equality is `COARSER_SAFE` (seek plus residual) and any other is `MISMATCH_UNSAFE`. That matches what the equality arm does for the same column. Verified by inspection.
- **`ConsumedConstraint.collation`** (the per-column override a `TUPLE_IN` uses). Still read first in `classifyCollationCover`. A `TUPLE_IN` is never a prefix equality. Verified by inspection; the equality arm's existing tests cover the override.
- **Module-listed seek.** Must behave exactly as before. Verified by the existing case at `test/vtab/module-seek-filters.spec.ts:122-131`, which fails if a listed NOCASE equality stops taking the range rule.
- **Store module.** Offers the plan for a BINARY prefix over a non-BINARY key column once its gates go. Its remaining gates on that arm are about key bytes and do not read the predicate's collation (`indexPrefixSeekIsCollationExact`, `indexRangeAtPositionIsOrderSafe`, `pkOrderPreservingPrefix`). Verified by the wrapped-store test below and by `yarn test:store`.
- **Isolation wrapper.** Verified by the wrapped-store test below, which stages rows in an open transaction.
- **Exported type.** `EqualityPrefix.collationsExact` disappears from the public surface of `@quereus/quereus`. No compatibility shim (project rule). See *Downstream*.

## Tests

Plan shape in this repo is asserted either through the `query_plan(?)` table function (`select json_group_array(op) as ops from query_plan(?)`, as `planOps` does in `range-seek-collation-bounds.spec.ts:29-36`) or by walking `db.getPlan(sql)` for node classes (`collectNodes`, `test/optimizer/pushed-constraints-recorded.spec.ts:31-54`). Use the second form for the new engine cases, because the seek kind and the position of the `Filter` both matter: a prefix-range seek is an `IndexSeekNode` whose `filterInfo.accessPath.plan` is `'prefixRangeSeek'` (idiom at `test/vtab/access-path.spec.ts:178-184`). In the store tests the same fact is asserted as `plan=7;prefixLen=1` in the `properties` column (`planProperties`, defined at `packages/quereus-store/test/pushdown.spec.ts:115`, used at `:1015-1018`).

New cases in `packages/quereus/test/optimizer/range-seek-collation-bounds.spec.ts`, in a describe next to "prefix-range with a non-BINARY leading column". All three use `create table pe (k text collate nocase, g integer, primary key (k, g)) using <module>` holding `('alice', 1), ('ALICE', 2), ('alice', 3), ('ALICE', 4), ('Alice', 5), ('bob', 2), ('ALICE ', 6)`. The first four rows interleave case variants by `g`; two rows differing only in the case of `k` may coexist because `g` differs (measured: inserting `('ALICE', 1)` beside `('alice', 1)` fails with a UNIQUE error, `('ALICE', 2)` is accepted).

- **BINARY prefix over the NOCASE key column, stock memory module.** `select k, g from pe where k = 'ALICE' collate binary and g > 1`. Expect rows `('ALICE', 2), ('ALICE', 4)` in that order; exactly one `IndexSeekNode`, with access-path plan `'prefixRangeSeek'`; exactly one `FilterNode` in the plan, whose source is that seek. Today: the same rows, from `Filter (g > 1)` over `Filter (k = 'ALICE' collate binary)` over an `eqSeek`. `('ALICE', 4)` is the row a walk that compared the prefix under BINARY would lose.
- **Matched prefix, module without the flag, descending order.** Register a memory module whose `getBestAccessPlan` returns the stock plan without `honorsCollatedRangeBounds` (a subclass of a few lines, local to the spec; no existing test module does this). `select k, g from pe where k = 'ALICE' and g > 1 order by g desc`. Expect rows `('Alice', 5), ('ALICE', 4), ('alice', 3), ('ALICE', 2)` in that order; one `IndexSeekNode` with plan `'prefixRangeSeek'`; no `FilterNode`, `SortNode` or `SeqScanNode`. Today: `Filter` over `SeqScan`, no `Sort`, rows in ascending `g`. This is the reproduction of the wrong-order result and of the lost seek.
- **RTRIM predicate still declines.** Use `CollationBlindMemoryModule` (`test/vtab/_collation-blind-memory-module.ts`), which offers the plan because it cannot see the predicate's collation. `select k, g from pe where k = 'ALICE' collate rtrim and g > 1`. Expect rows `('ALICE', 2), ('ALICE', 4), ('ALICE ', 6)`; no `IndexSeekNode`; one `SeqScanNode`. A seek here would return the NOCASE group and lose `('ALICE ', 6)`.

Changed expectations (the gates these cases pinned are removed):

- `packages/quereus/test/vtab/memory-access-plan-collation.spec.ts:65-81`: `handledFilters` becomes `[true, true]`. Rename the case and replace its comment: the module now offers the prefix-range plan and the engine re-applies the BINARY equality.
- `packages/quereus-store/test/access-plan-predicate-collation.spec.ts:72-76`: `handled` becomes `[true, true]`; rename the case the same way.

New case in `packages/quereus-store/test/isolated-store.spec.ts`, in the describe "collated PK range under an open transaction" (503-545), which registers the store behind the isolation wrapper:

- `create table pe (k text collate nocase, g integer, primary key (k, g)) using store`; insert `('alice', 1), ('ALICE', 2), ('ALICE', 4), ('bob', 2)`; `begin`; insert `('alice', 3), ('Alice', 5), ('ALICE', 6), ('bob', 9)`. `select k, g from pe where k = 'ALICE' collate binary and g > 1` returns `('ALICE', 2), ('ALICE', 4), ('ALICE', 6)` in that order, and its plan properties match `/plan=7;prefixLen=1/`. Today the rows are the same and the plan is `plan=2`. This covers the store's window, the wrapper's re-check of staged rows and the merge for the new shape in one composition.

No other test is owed. Do not add tests for the helper functions, the removed parameter, or the removed field; the type checker covers those.

## Docs

Each of these describes the old behaviour and must change in this ticket.

- `rule-select-access-path.ts:954-956`, the comment in the arm ("any collation mismatch on a prefix-range seek reorders the walked index window"). Replace with: a prefix equality pins its column to one group of the index, so it is judged as an equality, and a BINARY one over a coarser key column is re-applied above the seek; a trailing bound under another collation selects a non-contiguous set, so it declines.
- `:937-939`, the consumption comment: add the third outcome, the residual re-applied above the seek.
- `:1891-1898`, the `NOTE:` on `orderingClaimSurvivesCollation`. Delete it; the shape it describes no longer exists.
- `:2014-2029`, the doc comment of `classifyCollationCover`. Drop the `isEquality` paragraph; say that each constraint's operator selects the rule, that `ConsumedConstraint.rule` can force the range rule, and that only an equality can be `COARSER_SAFE`.
- `:1799-1812`, the `CollationCover` doc: "any range/prefix mismatch" becomes "any range-bound mismatch".
- `:663-678`, the `moduleSeekCover` comment: say the range rule is applied through `rule: 'range'`. Keep the accepted-tradeoff `NOTE:` as it is.
- `best-access-plan.ts:335-341`, `rangeServesKeyColumn`: remove "or an equality in a prefix-range seek's prefix".
- `best-access-plan.ts:593-613`, `honorsCollatedRangeBounds`: it governs range bounds, `BETWEEN`, `OR_RANGE` and the trailing bound of a prefix-range seek. Add the sentence: "A module that offers a prefix-range plan evaluates each prefix equality under that index key column's declared collation, exactly as it does for an equality seek, whether or not it sets this flag."
- `memory/module.ts:918-922` and `store-module-access-plan.ts:943-953`, `985-986`, `1399-1410`, `1491-1496`, plus the `collationsExact` mention at `471-474`: remove the statements that the rule checks a prefix-range's prefix as range bounds. Where a doc lists what the arm needs, the prefix now needs what any equality needs (`equalityServesKeyColumn`), and only the trailing bound needs an equal collation.
- `docs/module-authoring.md:179`, the "A prefix-range seek" bullet. Rewrite: the prefix equalities follow the equality bullet above (BINARY, or equal to the column's collation) and the trailing bound follows the range bullet; the module must evaluate each prefix equality under the key column's collation for the whole walk (start, match and stop), exactly as for an equality seek, and must not stop at the first row that differs under BINARY; for a BINARY predicate over a non-BINARY column the engine re-applies the equality above the seek.
- `docs/module-authoring.md:182`: `resolveEqualityPrefix` no longer returns "whether every pin compares under its column's own collation".
- `docs/optimizer-rules.md:17`: "Range / prefix-range / OR_RANGE seeks are stricter" becomes range, `OR_RANGE`, and the trailing bound of a prefix-range seek; add that the prefix equalities of a prefix-range seek are classified as equalities, with the coarser case kept as seek plus residual.

Read and left as they are: `docs/optimizer.md:795-798` (still accurate), `docs/module-authoring.md:412` (module-listed seeks, unchanged), `docs/optimizer-retrieve.md:98-102`.

## Downstream

Lamina's `makeCompoundPlan` (`packages/lamina-quereus/src/planner.ts`, in the lamina repository) withholds its range tail whenever a consumed prefix equality sits on a collation-folded member, because this arm would decline it; its `NOTE:` names this ticket as the condition for dropping that gate. If lamina reads `EqualityPrefix.collationsExact`, that field is gone after this ticket and the read must be removed with the gate.

## TODO

- Add `isEqualityOp`, the `rule?: 'range'` field on `ConsumedConstraint`, and derive the rule per constraint in `classifyCollationCover`; remove its `isEquality` parameter and update the seven call sites.
- Use `isEqualityOp` in `orderingClaimSurvivesCollation`.
- Set `rule: 'range'` in `moduleSeekCover`.
- Add `withCoverResidual` and use it in the equality arm, the prefix-range arm and the legacy primary-key equality arm.
- Remove the `collationsExact` gates in the memory module and the store module, then delete the field from `EqualityPrefix` and `resolveEqualityPrefix`.
- Rewrite the comments and docs listed under *Docs*.
- Add the three engine cases and the wrapped-store case; change the two expectations.
- Run `yarn build`, `yarn test`, `yarn lint`, and `yarn test:store` (the store's planner changed).
