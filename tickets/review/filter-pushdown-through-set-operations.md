description: A filter on a view built from a union of several selects is now passed into each select, and a filter mixing a plain view column with a computed one now sends the plain-column part below the view's select list, so looking up one key through such a view seeks instead of reading every row. Review the two optimizer changes and their soundness gates.
architecture: docs/optimizer.md#predicate-analysis-and-pushdown
files: packages/quereus/src/planner/rules/predicate/rule-set-operation-predicate-pushdown.ts (new), packages/quereus/src/planner/analysis/remap-column-refs.ts (new), packages/quereus/src/planner/rules/predicate/rule-predicate-pushdown.ts, packages/quereus/src/planner/rules/predicate/rule-aggregate-predicate-pushdown.ts, packages/quereus/src/planner/optimizer.ts, packages/quereus/test/plan/predicate-pushdown.spec.ts, packages/quereus/test/logic/07.7.10-set-op-predicate-pushdown.sqllogic (new), packages/quereus/test/optimizer/filter-selectivity.spec.ts, packages/quereus/test/optimizer/column-origins.spec.ts, packages/quereus/test/optimizer/predicate-pushdown.spec.ts, packages/quereus/test/fuzz.spec.ts, docs/optimizer-rule-families.md, docs/optimizer-rules.md, docs/optimizer.md, docs/optimizer-retrieve.md
----

# Review: push filters through set operations, and split a filter across a select list

Reported from SiteCAD: `select value from EffectiveParameter where entity_id = ? and name = 'flow'` over a three-arm `union all` view with a lateral `json_each` and a computed `name` column cost about as much as `count(*)` of the whole view. Two independent gaps caused it; both are closed.

## What changed

**Split across a Project** (`rule-predicate-pushdown.ts`, `pushAcrossProject` / `readsOnlyProjectInput`). The Project arm used to move the Filter only when *every* attribute the whole predicate read existed below the Project. It now splits per conjunct: a conjunct whose dependency set (`collectPredicateAttributeIds`, including sub-query correlations) lies in `project.source`'s attributes goes into a Filter below; the rest stays in a residual Filter above the rebuilt Project. Project rebuild unchanged (same projections, attribute ids preserved, `preserveInputColumns`). The two existing `NOTE:`s moved with the check. Column-free conjuncts are still pushable vacuously.

**New rule `set-operation-predicate-pushdown`** (`rule-set-operation-predicate-pushdown.ts`), registered in the Structural pass right after `predicate-pushdown`, `rewrite`, `sideEffectMode: 'aware'`. On `Filter(SetOperation)` it moves each admissible conjunct into a Filter on both operands: unchanged on the left (the set operation's data output ids are the left operand's), re-pointed on the right via the new shared helper `remapColumnRefs` (`analysis/remap-column-refs.ts`), which replaced the aggregate rule's private `rewriteOutputToSource` (that rule now uses the helper; behaviour identical). Rebuild via `setOp.withChildren`.

Per conjunct, it stays above when: it reads no data column; it is not functional; it has a sub-query; **type agreement** fails for a column it reads (operand logical type instance ≠ resolved type, or collation *contribution* — name **and rank** via `collationContribution` — differs; I compare rank too because a comparison between two union columns resolves by rank, so a name-only check could re-resolve `x = y` differently on an arm); or, for `union`/`intersect`/`except` only, the **dedup gate** fails (a column it reads has semantic ordering, or a non-BINARY resolved collation over a text-capable type). Whole-node refusal on `hasSurfacedFlags` and on a write anywhere in the set operation's subtree.

## Verified plan shapes (by `query_plan()` during implementation)

- Reported query: every access is `INDEXSEEK` (Solid, Instance ×2, Solid, Component); with the new rule disabled every arm is `INDEXSCAN` + hash join.
- Expression arm (`select i.entity_id + 0, …`): Filter lands directly above that arm's Project (the arm scans); the other arm seeks.
- `union` / `intersect` over integer keys filtered by key: both arms `INDEXSEEK`.
- NOCASE ∪ defaulted-BINARY and NOCASE ∪ declared-BINARY `union all` with `x = 'abc'`: Filter stays above the union.
- NOCASE `union` / `except` with `x collate binary = 'abc'`: Filter stays above.

## Tests added / changed

- `test/plan/predicate-pushdown.spec.ts` › "predicate pushed through a union all view with a computed column": the reported shape with `:id`; asserts every access node is `INDEXSEEK` and that the sought tables are exactly Solid, Instance, Component; plus the returned rows.
- `test/logic/07.7.10-set-op-predicate-pushdown.sqllogic` (rows): §1 the reported view (several keys, a missing key, computed-column-only filter); §2 expression arm; §3 `union` over keys; §4 NOCASE ∪ BINARY `union all` in both collation-resolution directions; §5 NOCASE `union` and `except` representative-choice cases (expected `[]`). I confirmed §4 fails with the type-agreement gate bypassed, and the §5 `union` and `except` queries each fail with the dedup gate bypassed.
- `test/optimizer/filter-selectivity.spec.ts`: three tests ("does not attribute a set-operation output to its left branch", "still estimates the base-table side of a join whose other side is a set operation", "leaves a filter over a gathered union all unstamped") needed a Filter left *above* a set operation; the new rule moved it into the arms (where it is correctly stamped from the arm's own table). They now call a new `keepFiltersAboveSetOperations(db)` helper that disables the new rule — that shape is still what the rule produces for any conjunct it declines. Reviewer: judge whether a naturally declined conjunct would be a better fixture.
- `test/optimizer/column-origins.spec.ts` › "attributes nothing under a set operation": now locates the `SetOperationNode` directly instead of "the Filter over the set operation" (which no longer exists in that plan).
- `test/fuzz.spec.ts`: `set-operation-predicate-pushdown` added to `PREDICATE_RULES` (differential testing of predicate rules).
- `test/optimizer/predicate-pushdown.spec.ts`: comment only (stale `canPushAcrossProject` name).

## Validation run

`yarn build` clean; `yarn workspace @quereus/quereus lint` clean; full quereus mocha suite (no `--bail`) 11266 passing; repo-wide `yarn test` all green. Golden plans did not change.

## Known gaps and judgment calls for the reviewer

- **Pessimistic type agreement** (`NOTE:` at `columnTypesAgree`): a `select null` arm, INTEGER ∪ REAL (resolved NUMERIC), and a defaulted-BINARY arm against a declared-NOCASE one all keep the filter above the union.
- **Value identity tripwire** (`NOTE:` at `isValueDiscriminating`): storage-class comparison equates `1`, `1n` and `true`; an ANY column holding both `1` and `true` under a distinct `union` would be unsound only if some predicate can tell them apart. Not tested.
- **Display only**: the re-pointed right-arm column reference keeps the original AST, so `query_plan()` shows e.g. `WHERE z.cat = 'x'` on both arms (the aggregate rule already did the same).
- **Evaluation order** across the Project split: pushed conjuncts now run before residual ones. No test, as the ticket specified.
- **Not tested**: correlated set-operation bodies (outer ids are left unmapped; the arm Project then refuses them), membership-flag refusal, side-effect refusal, sub-query and non-deterministic conjuncts — by inspection only.
- **MV analysis**: no change needed — `database-materialized-views-plan-builders.ts` (~line 263) already returns no bounded-delta arm for any body containing a `SetOperation`, and the maintenance-equivalence tests did not regress from the Project split. `query-rewrite*.spec.ts` `SHAPE_RULES` left alone (no set-operation fragments; tests pass).
- **Docs**: `docs/optimizer.md`'s sideEffect table row for `predicate/` now lists join- and set-operation-pushdown; I dropped "inference" from it because `predicate-inference-equivalence` is `'safe'` in the manifest. `docs/optimizer-retrieve.md` used to claim branch pushdown already worked; it now names the rule.
- **Performance at SiteCAD scale was not measured**; only plan shape and rows were checked.
