description: A query matching a list of multi-column keys, written as "(a = 1 and b = 2) or (a = 3 and b = 4) or …", now looks each key up in a matching index instead of reading the whole table. Review the new key-list constraint, the planner and memory-module changes, and two fixes outside the original plan that the feature needed.
prereq: memory-prefix-in-multi-seek
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/vtab/best-access-plan.ts (`TUPLE_IN` op and fields, `tupleInProblem`, `equalitySeekKeyCount` / `isMultiValueEquality` arms, `constrainedColumns`, `fillsEqualityRoleOn`, `equalityRoleFilterIndex`, `resolveEqualityPrefix`, `filterCollationOn`, widened `equalityServesKeyColumn` / `rangeServesKeyColumn`)
  - packages/quereus/src/planner/analysis/constraint-extractor.ts (`tryCollapseToTupleIn`, `tupleComponentOf`, `tupleValueExprs`)
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts (`handledSingleColumns`, `pickSeekEquality`, `seeksWholly`, `compositeSeekKeys` and the `SeekDimension` helpers, the all-equality block, `classifyCollationCover.residualConstraints`, `orderingClaimSurvivesCollation`)
  - packages/quereus/src/vtab/memory/module.ts (`findEqualityMatches` on `resolveEqualityPrefix`, `blockedByUnservedEquality`, `isMultiValueEqualityOnAny`)
  - packages/quereus/src/planner/rules/cache/rule-scalar-cse.ts (`isColumnConstantPredicate`)
  - packages/quereus-isolation/src/isolated-table.ts (`buildMultiSeekWindowMatcher`)
  - packages/quereus/src/planner/analysis/predicate-normalizer.ts (`NOTE:` on `collectAssociative`)
  - packages/quereus/src/index.ts (exports)
  - docs/module-authoring.md, docs/optimizer-fd.md, docs/memory-table.md, docs/optimizer-rules.md, docs/design-isolation-layer.md, docs/plugins.md
----
# Review: seek an OR of whole-key conjunctions as a list of key tuples

## What was built

**New constraint op `TUPLE_IN`** (`vtab/best-access-plan.ts`). Fields `tupleColumns` (≥2 distinct columns, `[0] === columnIndex`), `tuples` (one key per entry; an entry is `undefined` for a non-literal component), `tupleCollations` (per column). `validateAccessPlanRequest` rejects a malformed one with `FORMAT` (the full list of checks is in `tupleInProblem`). `equalitySeekKeyCount` returns `tuples.length`; `isMultiValueEquality` is always true for it; it cannot be listed in `moduleSeekFilters` (the existing op whitelist already excludes it; doc sentence updated).

**Shared equality pick** `resolveEqualityPrefix(filters, keyColumns)` → `{ picks, seekKeyCount, isMultiSeek, collationsExact }`. Per key column, the pick is the first usable `=`, well-formed `IN`, or `TUPLE_IN` listing the column (`equalityRoleFilterIndex`); a `TUPLE_IN` counts its tuples once. `equalityServesKeyColumn` / `rangeServesKeyColumn` now take `Pick<IndexColumnSchema, 'index' | 'collation'>` so they can read a `TUPLE_IN`'s per-column collation (callers already passed full column schemas). Exported from the package index with `EqualityPrefix`, `constrainedColumns`, `fillsEqualityRoleOn`, `equalityRoleFilterIndex`.

**Extractor** (case 3 of `tryExtractOrBranches`): after the `IN` and `OR_RANGE` collapses fail, an OR whose every branch pins the same ≥2 columns, each once, with `=` or single-value `IN`, becomes a `TUPLE_IN`. Tuples follow the first branch's column order; `tupleValueExprs` holds each component's value expression (never the comparison); `bindingKind` is `literal` or `mixed`; `correlated` is set when any component is correlated. The existing collation pre-gate applies unchanged. NULL-bearing literal tuples are kept (the rule drops them).

**Memory module**: `findEqualityMatches` is now `resolveEqualityPrefix` plus the handled array. `blockedByUnservedEquality` uses the same pick. The two ordering gates (`adjustPlanForOrdering`, `evaluateOrderingOnlyPlans`) treat a multi-valued equality on any `TUPLE_IN` column as breaking that column's order (`isMultiValueEqualityOnAny`).

**Access-path rule** (`selectPhysicalNodeFromPlan`):
- Equality pick per seek column (`pickSeekEquality`): an `=` / `IN` still counts when its column has any handled single-column filter (the unchanged positional contract); a `TUPLE_IN` only when that `TUPLE_IN` is itself handled. So a module that doesn't know the op (the store) sees exactly today's plans. `handledByCol` now excludes `TUPLE_IN`, in the legacy path too, so a handled `TUPLE_IN` never makes the range pickers grab an unhandled bound on its first column.
- The composite multi-seek is rebuilt on dimensions (`compositeSeekKeys`): one dimension per distinct picked constraint, either a column's `=` / `IN` values or a `TUPLE_IN`'s tuples projected onto the seek columns that picked it, then the cartesian product over dimensions. The old composite `IN` cross-product arm was replaced by this, not kept beside it. All-literal → `reduceLiteralSeekTuples` (NULL-bearing dropped, deduped) and EmptyResult if nothing is left. Otherwise the raw product is kept. A `TUPLE_IN` tuple with a literal NULL anywhere is dropped in both paths. A single-seek-column `TUPLE_IN` (index on `a`) goes through the same code; `seekWidth` is emitted only when > 1, so the single-column idxStr format is unchanged.
- Consumption: a `TUPLE_IN` is consumed only when every one of its columns is a seek column that picked it (`seeksWholly`), or when the collation cover's residual already re-applies it (new `CollationCoverDecision.residualConstraints`, which avoids a duplicate Filter). Otherwise `reattachUnconsumedConstraints` re-applies the original OR.
- The collation cover classifies each seek column with that column's collation (`ConsumedConstraint.collation`).
- `orderingClaimSurvivesCollation` checks every `TUPLE_IN` column as an equality, but only when the `TUPLE_IN` is handled (it never pins a column).

## Changes outside the ticket's file list (please scrutinise)

1. **Scalar CSE gate** (`rule-scalar-cse.ts`). CSE hoisted any repeated `a = 1` (and repeated whole conjunctions) into a computed `$cse_` column under the Filter, which hid the comparisons from extraction. So any literal key list where tuples share a value scanned, even though the bound-parameter form seeked. CSE now skips a comparison between a column and a literal/parameter (casts looked through), and any AND/OR built only from those. `replaceAllDuplicates` returns early on such a subtree, which also keeps it linear on a 512-branch OR. This changes plans wherever a query repeated such a comparison: the comparison is now evaluated twice instead of once, and it may now seek. No existing test changed. `docs/optimizer-rules.md` updated.
2. **Isolation-layer window matcher** (`quereus-isolation/src/isolated-table.ts`). `buildConstraintMatcher` read a multi-seek's EQ entries as one value set per column, so it accepted the cross product. That was exact while every composite multi-seek was a cross product. For a consumed `TUPLE_IN` it leaked staged rows: under isolation, a staged `(1, 20)` came back for `(a = 1 and b = 10) or (a = 2 and b = 20)`. Reproduced first (the new test failed with `[1,2,3,4,5]`), then fixed: `buildMultiSeekWindowMatcher` groups the entries into `inCount` keys of `seekWidth` values (from idxStr) and requires the row to equal one whole key. If the entries don't group cleanly it falls back to the old per-column reading. The overlay *seeks* (`overlay-seek.ts`) still take per-column value sets, a safe superset; only a comment changed there.

## Validation / use cases to try

- `select … where (a = 1 and b = 10) or (a = 2 and b = 20)` over `index (a, b)`: EXPLAIN shows `INDEX SEEK … USING <idx>`, idxStr `plan=5;inCount=2;seekWidth=2`, no Filter.
- Repeated keys or keys written b-first collapse in `inCount` (literals). Parameters keep the raw count and rely on the runtime's equal-adjacent-key skip and PK dedup.
- Index on `(a)` or `(a, z)` only: seeks the distinct leading values, with a Filter re-checking the OR above the seek.
- `b = 20 and ((a = 1 and b = 20) or …)`: `b`'s pick is the `=`, the tuple is partial, and the OR is re-checked.
- NOCASE column with a `collate binary` index: the module declines (NOCASE doesn't refine BINARY), giving a scan with the OR as residual.
- Correlated: `(select count(*) from c where (a = o.x and b = o.y) or (a = o.z and b = o.w))` seeks per outer row with correct counts (checked by probe, no test).
- Composite primary key `(a, b)`: seeks `primary` (checked by probe).
- Store module: unaware, so the OR stays residual as before. Its pickers match `'='` / `'IN'` only (`EQ_OR_IN_OPS`), and `pickSeekEquality` ignores an unhandled `TUPLE_IN`.

## Tests added

- `packages/quereus/test/logic/07.9.2-or-of-key-tuples.sqllogic` (results only, `standalone-index-ddl`). Covers: two keys with no cross-product rows; repeated keys and shared leading values; swapped column order; literal NULL component and all-NULL keys; bound values with a repeat; a bound NULL; the `b = 20`-first positional case; a delete through the shape; partial index `(a)`; partial index `(a, z)`. Passes on memory and on the store.
- `packages/quereus/test/optimizer/in-multiseek-incount.spec.ts` › "OR of key tuples": `inCount` is 3 for five branches whose cross product would be 6, with no Filter (this also pins column-order normalization, since an unnormalized b-first branch would be a 4th key); the partial index `(a)` gives `inCount` 2 plus one Filter.
- `packages/quereus/test/planner/constraint-extractor.spec.ts` › "OR → TUPLE_IN collapse": a branch pinning fewer columns stays residual.
- `packages/quereus-isolation/test/secondary-read-overlay-seek.spec.ts` › "a key-list read admits staged rows equal to a whole key…": reproduces the window leak (failed before the fix).

Ran: `yarn build`, `yarn typecheck`, `yarn lint`, `yarn test` (all workspaces green), `yarn test:store` (11,204 passing, 30 pending).

## Known gaps and honest notes

- **Planning cost of wide ORs is superlinear, but not because of this change.** Measured on a 40,000-row memory table: a 512-branch bound key OR plans in ~340 ms (64: 14 ms, 256: 60 ms), and a non-collapsible OR of the same size in ~620 ms. A CPU profile points at `predicate-normalizer.ts` `collectAssociative` (re-flattens the subtree at every level, O(n²)) and `fingerprintExpression`. Parked as a `NOTE:` tripwire at `collectAssociative` and passed to `fk-composite-key-batch-seeks` (its acceptance measurement will show whether it matters). EXPLAIN scales the same way, for the same reason. `extractFromExpression` per branch and the new collapse are linear.
- `reduceLiteralSeekTuples` is quadratic dedup (pre-existing; now sees up to a few hundred tuples). Literal n=512 planned in about the same time as bound n=512, so it isn't dominant. No NOTE added; mention if you want one.
- `blockedByUnservedEquality` now also blocks a range on a column whose first equality pick is a `TUPLE_IN` the index can't serve (a NOCASE tuple column over a BINARY key). Conservative: it loses a range seek in a rare shape and keeps the module's claim aligned with the rule's pick.
- In the dynamic (non-literal) path, a multi-value `IN` dimension keeps literal NULLs, exactly as the old composite arm did. Only `TUPLE_IN` tuples with a literal NULL are dropped there.
- The `orderingClaimSurvivesCollation` `TUPLE_IN` arm and the `correlated` flag reaching `index-nested-loop`'s `admitSeekLeaf` gate were checked by inspection and probe, not by tests. The memory module never claims an order over a handled `TUPLE_IN` anyway.
- The memory module prices a partially covered `TUPLE_IN` as the projected seek (`inCardinality = tuples.length`, an upper bound on distinct projections). It does not read `request.limit`, so the "price as not applied under a limit" rule has no site here; it is documented for module authors.
- `index-descriptor.ts`, `rule-key-set-seek`, `rule-grow-retrieve` (`dedupeConstraints` keys on source expression + column + op, and the whole OR is unique), `computeCoveredKeysForConstraints`, `change-scope.ts` and `isLiteralNullComparison` needed no change: each matches specific ops and ignores `TUPLE_IN`.

## Review findings

(to be filled by the reviewer)
