description: A query that matches a list of multi-column keys, written as "(a = 1 and b = 2) or (a = 3 and b = 4) or …", currently reads the whole table and tests every pair on every row. Teach the planner to recognise that shape as a list of keys and look each key up in a matching index, so the bulk foreign-key paths can send composite keys in large batches.
prereq: memory-prefix-in-multi-seek
architecture: docs/module-authoring.md
difficulty: hard
files:
  - packages/quereus/src/vtab/best-access-plan.ts (`ConstraintOp`, `PredicateConstraint`, `equalitySeekKeyCount`, `isMultiValueEquality`, `equalityServesKeyColumn`, `validateAccessPlanRequest`, `moduleSeekFiltersProblem` / the module-listed-seek rules)
  - packages/quereus/src/planner/analysis/constraint-extractor.ts (`tryExtractOrBranches` ~line 720, `collapseBranchesToIn`, `orBranchConstraintCollationOk`, planner-side `PredicateConstraint`, `computeCoveredKeysForConstraints`)
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts (`selectPhysicalNodeFromPlan`: `eqBySeekCol`, `handledByCol`, `hasMultiValueIn`, the composite multi-seek arm and `cartesianProduct`, `reduceLiteralSeekTuples`, consumed-set handling)
  - packages/quereus/src/vtab/memory/module.ts (`findEqualityMatches`, `firstEqualityFilter`, `blockedByUnservedEquality`, `collectEqualityBoundColumns`)
  - packages/quereus/src/planner/rules/join/index-nested-loop.ts, packages/quereus/src/planner/rules/retrieve/rule-grow-retrieve.ts, packages/quereus/src/planner/rules/access/rule-key-set-seek.ts (constraint consumers to check for the new op)
  - docs/module-authoring.md (§ 2. Index-Based Access: `PredicateConstraint`, the collation rules, the positional contract, module-listed seeks)
  - docs/optimizer-fd.md (OR-collapse gates bullet, line ~106)
  - docs/memory-table.md (§ Current Limitations: composite multi-seek bullet)
----
# Seek an OR of whole-key conjunctions as a list of key tuples

Split from plan ticket `fk-batch-multi-key-match-seeks` (arm 2). Builds on `memory-prefix-in-multi-seek` (prefix multi-seek runtime and the equal-adjacent-key skip). The store module's support and the foreign-key batch change that cashes this in are `fk-composite-key-batch-seeks`.

## Problem

`delete from c where (a = ? and b = ?) or (a = ? and b = ?) …` with `index c_ab (a, b)` plans as a full scan with the OR as a residual, testing every term on every row. `a in (…) and b in (…)` seeks, but over the cross product of the two lists, which matches pairs that are not keys and grows as the square of the list. Measured (review of `fk-cascade-actions-batch-per-statement`, memory module): composite `on delete cascade` key, 40,000-row child indexed on `(a, b)`, `delete from p where a < 1000` sending up to 512 keys per OR statement: 20,220 ms; one key per statement (what the action batch does today): 255 ms.

Today `tryExtractOrBranches` collapses an OR only when every branch constrains one column (into `IN`, or `OR_RANGE`); a branch with two constraints on two columns makes the whole OR residual. The module interface has no constraint that spans several columns, so no module can be offered the shape.

## Design

### A new constraint op: `TUPLE_IN`

Chosen over the alternatives below because it is additive and safe for modules that do not know it: an unknown op fills no role in either bundled module's pickers (they match `'='` / `'IN'`), so an unaware module declines and the OR stays residual exactly as today.

Public (`vtab/best-access-plan.ts`):

```ts
export type ConstraintOp = … | 'OR_RANGE' | 'TUPLE_IN';

interface PredicateConstraint {
	// for TUPLE_IN: columnIndex = tupleColumns[0]; value absent
	tupleColumns?: readonly number[];          // ≥ 2 distinct column indexes, in the order tuples list them
	tuples?: readonly (readonly SqlValue[])[]; // plan-time values, one array per key, parallel to tupleColumns; an entry is undefined for a non-literal binding
	tupleCollations?: readonly string[];       // normalized, parallel to tupleColumns; `collation` = tupleCollations[0]
}
```

`validateAccessPlanRequest` rejects (FORMAT) a malformed `TUPLE_IN`: fewer than two columns, a repeated column, `columnIndex !== tupleColumns[0]`, an empty `tuples`, a tuple of the wrong width, mismatched `tupleCollations` length, or `value`/`runtimeSet` present. A `TUPLE_IN` cannot be listed in `moduleSeekFilters` (add it to that rule and its doc sentence).

Planner side (`constraint-extractor.ts`): add `tupleValueExprs?: ScalarPlanNode[][]` parallel to `tuples`, each entry the value expression (never the comparison — docs/optimizer-rule-families.md § "Value expressions are values", OPT-061), plus the usual `bindingKind` summary and `correlated` (true when any value is correlated — do not repeat the omission backlog `debt-or-in-collapse-drops-correlated-flag` records for the `IN` collapse).

### Extraction (case 3 of `tryExtractOrBranches`)

After the `IN` and `OR_RANGE` cases fail, collapse to `TUPLE_IN` when:

- every branch is fully extracted (already required), and every branch constraint is `=` or a single-value `IN`;
- each branch constrains at least two columns, each exactly once (two constraints on one column in a branch → decline);
- every branch constrains the same set of columns (by `attributeId`) of one table (already required);
- the collation pre-gate already in place passes (each branch constraint compares under its column's own collation), so `tupleCollations[i]` is column `i`'s collation.

Tuples are normalized to the first branch's column order. `sourceExpression` is the whole OR, so an unconsumed `TUPLE_IN` reattaches the original OR as the residual. A literal tuple with a NULL component matches nothing; keep it in the constraint (the rule drops it, as it drops NULL-bearing cross-product tuples) so `tuples` stays aligned with the branches.

### Shared equality-prefix resolution

Both bundled modules resolve "which key columns are pinned by equality, and how many seek keys that makes" with parallel code (`findEqualityMatches` in the memory module, `resolveEqualityPins` in the store). A `TUPLE_IN` breaks the per-column product: it pins several columns but contributes `tuples.length` keys once, not once per column. Add one exported helper to `best-access-plan.ts` and use it from the memory module here (the store adopts it in `fk-composite-key-batch-seeks`):

```ts
export interface EqualityPrefix {
	picks: number[];          // filter index pinning each leading key column, in key order (length = pinned prefix)
	seekKeyCount: number;     // product over the DISTINCT picked filters; a TUPLE_IN counts tuples.length once
	isMultiSeek: boolean;     // any picked filter multi-valued; a TUPLE_IN always is
	collationsExact: boolean; // as today
}
export function resolveEqualityPrefix(filters, keyColumns): EqualityPrefix;
```

Rule, applied per key column in order: the column's equality-role filter is the first usable filter in `filters` order that is `=`, a well-formed `IN`, or a `TUPLE_IN` listing the column; the prefix stops at a column with none, or whose pick cannot serve it (`equalityServesKeyColumn`, reading the tuple's per-column collation for a `TUPLE_IN`). This is the positional pick the rule must mirror exactly (below).

**Partial coverage.** A `TUPLE_IN` whose columns are not all inside the pinned prefix (index on `(a)` only, or `(a, z)`, for a tuple over `(a, b)`; or a column whose first pick is some other filter) is still usable: the seek runs over the tuples projected onto the pinned columns, which returns a superset, and the `TUPLE_IN` is re-checked as a residual. The module claims it handled; the rule does not consume it, and `reattachUnconsumedConstraints` re-applies the OR — the existing "claimed but not consumed" path. This matters for the foreign-key use: a composite child key indexed only on its first column must not regress from per-key seeks to a scan once the batch sends wide ORs. A module pricing against `request.limit` must treat a partially covered `TUPLE_IN` as not applied (it leaves a filter above the scan, so no `FilterInfo.limit` is stamped).

### Memory module

Replace `findEqualityMatches`'s pick/product loop with `resolveEqualityPrefix` (keep the result shape the callers read). `firstEqualityFilter` / `blockedByUnservedEquality` / `collectEqualityBoundColumns` must agree with the helper on the pick; a `TUPLE_IN` never counts as pinning a column for ordering (it is multi-valued). With `memory-prefix-in-multi-seek` landed, a whole-key or prefix multi-seek over the picked columns is already servable at run time.

### Access-path rule (`selectPhysicalNodeFromPlan`)

- The per-seek-column equality pick (`eqBySeekCol`) must follow the same rule as the helper, reading the handled flag per filter (not per `columnIndex`: a handled `TUPLE_IN` covers columns other than its own `columnIndex`).
- Treat the composite multi-seek's inputs as **dimensions**: each distinct picked filter is one dimension — a column's `=`/`IN` values, or a `TUPLE_IN`'s tuples projected onto those of its columns that are seek columns. Build the cartesian product over dimensions (a lone `TUPLE_IN` gives exactly its tuples, no cross product), then place each component at its seek column's position. Literal reduction (`reduceLiteralSeekTuples`: drop NULL-bearing, dedup) applies to the result when every dimension is literal; for a `TUPLE_IN` drop a tuple whose full tuple has a NULL even if the projection does not. Dynamic/mixed keys rely on the runtime NULL skip, equal-adjacent-key skip and PK dedup.
- A single-seek-column plan whose pick is a `TUPLE_IN` (index on `a` alone) goes through the same dimension code, not the one-column `IN` arm's `valueExpr` handling.
- Consume a `TUPLE_IN` only when every one of its columns is a seek column that picked it; otherwise leave it unconsumed so the OR is reattached.
- Collation cover: classify each seek column with that column's collation from the `TUPLE_IN`.
- Write the dimension building as its own helper function; `selectPhysicalNodeFromPlan` is already the subject of backlog `debt-access-path-seek-selection-is-one-giant-function`.

### Rejected alternatives

- **Hide the tuple list from modules** (emit per-column `IN`s tagged with a shared group): the module would price the cross product (512² seek keys for a 512-key batch), which the store caps at `MAX_MULTI_SEEK_KEYS` and the memory module overprices, so the seek would lose to a scan.
- **Row-value `IN` syntax** (`(a, b) in ((?, ?), …)`): the parser does not support it (`07.7.1-in-extras.sqllogic` asserts the error), and the OR spelling still needs the same planner support for user queries.
- **Reuse `op: 'IN'` with `tupleColumns`**: engine and module code keyed on `op === 'IN'` (pickers, `isMultiValueEquality`, `equalitySeekKeyCount`) would misread it as a one-column list; a distinct op fails closed.

## Edge cases & interactions

- **Positional agreement** between `resolveEqualityPrefix` and the rule's pick, including `b = 5` appearing before the `TUPLE_IN` in filter order (then `b`'s pick is the `=`, the tuple is partial, and the OR stays residual). Pin with a test (below).
- **Partial coverage** on index `(a)` and on `(a, z)` for a tuple over `(a, b)`: seeks the projected keys, OR reattached, correct rows. Test.
- **Duplicates**: repeated tuples (the FK batch pads chunks by repeating its last key) and duplicate projections (many tuples sharing `a`) must not repeat work: plan-time dedup for literals, the runtime equal-adjacent-key skip for parameters. Inspect EXPLAIN's `inCount` for literals; parameters by inspection of the scan-layer path from the prereq.
- **NULL components**, literal and bound: no match, no error. Test.
- **Collation**: a branch comparing under a collation other than its column's declines the whole collapse (existing gate); a NOCASE tuple column over a NOCASE index seeks; over a BINARY index the rule's cover declines to a scan plus residual. Test the decline case once.
- **Correlated values** (`(a = o.x and b = o.y) or …` in a correlated subquery): `correlated` set, so `index-nested-loop`'s `admitSeekLeaf` gate sees it. Inspection.
- **Other constraint consumers** that switch on `op` must ignore `TUPLE_IN` or handle it deliberately: `computeCoveredKeysForConstraints` (a `TUPLE_IN` never makes a key ≤1 row), `isLiteralNullComparison`, `rule-key-set-seek`, `index-nested-loop`, `rule-grow-retrieve`, `orderingClaimSurvivesCollation`, `index-descriptor.ts`. Inspection; a type-level exhaustive switch where one exists.
- **Unaware modules** (store until `fk-composite-key-batch-seeks`, third-party): must decline. The store's pickers match `'='`/`'IN'` only — confirm by inspection, and that `yarn test:store` is not needed for correctness here.
- **Large ORs**: 512 branches × 2 columns. `flattenOrDisjuncts` is iterative; check `extractFromExpression` per branch stays linear and that EXPLAIN of such a statement is not quadratic.
- **predicate-normalizer** does not distribute OR over AND (stated at its top), so the shape reaches the extractor intact.

## Tests

- Logic test (new file under `test/logic/`, numbered beside `07.9.1-in-value-list-composite-index.sqllogic`, `requires-capability: standalone-index-ddl`): OR of `(a = … and b = …)` over `index (a, b)` with duplicates, a NULL component, branch column order swapped, a partial-coverage index `(a)`, and the `b = 5`-first positional case. Results only, so the file also holds on the store.
- One plan assertion in `test/optimizer/`: the OR over `index (a, b)` on the memory module plans a multi-seek with `inCount` equal to the distinct tuple count (no cross product), and the partial-coverage case seeks with a residual filter.
- One extractor unit case (`test/planner/` or wherever `tryExtractOrBranches` is already tested — check `predicate-normalizer.spec.ts` / `extended-constraint-pushdown.spec.ts`) that a mixed branch (`(a = 1 and b = 2) or a = 3`) is not collapsed.

## TODO

- `best-access-plan.ts`: `TUPLE_IN` op and fields; validation; module-listed-seek exclusion; `resolveEqualityPrefix`; `isMultiValueEquality` true for `TUPLE_IN`.
- `constraint-extractor.ts`: case 3 collapse with value expressions, collations, binding summary, `correlated`.
- Memory module: adopt `resolveEqualityPrefix`; keep its pickers consistent.
- `rule-select-access-path.ts`: per-filter handled pick, dimension-based seek-key builder, partial-coverage consumption rule, per-column collation cover.
- Audit the other constraint consumers listed above.
- Tests listed above.
- Docs: docs/module-authoring.md (interface block, `TUPLE_IN` semantics and the partial-coverage claim, positional contract incl. the pick rule, `resolveEqualityPrefix` export, module-listed exclusion); docs/optimizer-fd.md OR-collapse bullet (third collapse form, same collation gate); docs/memory-table.md limitations bullet; export `resolveEqualityPrefix` (and the new types) from the package index if `equalityServesKeyColumn` is exported there.
- Run `yarn build`, `yarn test`, `yarn lint`.
