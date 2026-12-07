description: A filter on a view built from a union of several selects is now passed into each select, and a filter mixing a plain view column with a computed one now sends the plain-column part below the view's select list, so looking up one key through such a view seeks instead of reading every row.
architecture: docs/optimizer.md#predicate-analysis-and-pushdown
files: packages/quereus/src/planner/rules/predicate/rule-set-operation-predicate-pushdown.ts, packages/quereus/src/planner/analysis/remap-column-refs.ts, packages/quereus/src/planner/rules/predicate/rule-predicate-pushdown.ts, packages/quereus/src/planner/rules/predicate/rule-aggregate-predicate-pushdown.ts, packages/quereus/src/planner/optimizer.ts, packages/quereus/test/plan/predicate-pushdown.spec.ts, packages/quereus/test/logic/07.7.10-set-op-predicate-pushdown.sqllogic, packages/quereus/test/optimizer/filter-selectivity.spec.ts, packages/quereus/test/optimizer/column-origins.spec.ts, packages/quereus/test/fuzz.spec.ts, docs/optimizer-rule-families.md, docs/optimizer-rules.md, docs/optimizer.md, docs/optimizer-retrieve.md
----

# Filter pushdown through set operations, and split across a select list

Reported from SiteCAD: `select value from EffectiveParameter where entity_id = ? and name = 'flow'` over a three-arm `union all` view with a lateral `json_each` and a computed `name` column cost about as much as reading the whole view. Two gaps caused it; both are closed by `ticket(implement): filter-pushdown-through-set-operations`.

## What shipped

- **Split across a Project** (`rule-predicate-pushdown.ts`, `pushAcrossProject` / `readsOnlyProjectInput`): the decision to move a Filter below a Project is now made per conjunct. Conjuncts whose dependencies (including sub-query correlations) all exist in the Project's input go below; the rest stay in a residual Filter above the rebuilt Project (same projections and attribute ids).
- **New rule `set-operation-predicate-pushdown`** (`rule-set-operation-predicate-pushdown.ts`, Structural pass, right after `predicate-pushdown`, `sideEffectMode: 'aware'`): on `Filter(SetOperation)` it moves each admissible conjunct into a Filter on both operands — unchanged on the left, re-pointed onto the right operand's columns via the shared helper `analysis/remap-column-refs.ts` (which replaced the aggregate rule's private copy). Gates: type agreement between each operand column and the resolved output type (logical type and collation name + rank); for `union` / `intersect` / `except`, a value-identity gate (no semantic-ordering type, BINARY collation or a type that cannot hold text). Non-functional, column-free and sub-query-bearing conjuncts stay above; surfaced membership flags or a write in the subtree refuse the whole node.
- Reported query: every table access becomes `INDEXSEEK`.

## Review findings

**Read first:** the implement diff, in full, before the handoff. Then ran the code.

**Correctness — checked, no defect found.**
- Read the soundness argument per operator. `union all` commutes with selection unconditionally; `union` / `intersect` / `except` commute when the predicate answers the same for every row the set comparator calls equal, which the value-identity gate ensures (a conjunct reads only gated columns plus outer ids/parameters, which are constant per evaluation). Pushing into the right arm of `except` is sound under the same condition.
- `withChildren` routes through `SetOperationNode.create`, which re-aligns operand types; a Filter keeps column types, so alignment is a no-op and output ids survive (confirmed by reading `alignSetOpOperands`).
- DIFF is built as `(A except B) union (B except A)` with the operands shared; the outer `union` gates and each inner `except` re-splits correctly.
- Differential probe (temporary spec, deleted): 31 queries run with the new rule and `predicate-pushdown` enabled vs both disabled, comparing sorted result rows. Covered: all four operators and DIFF; nested `union all` / `union` chains in both nestings; a `select null` arm and INTEGER ∪ REAL (correctly declined); JSON under `union` (declined); NOCASE under `union all` (pushed) and `union` (declined), with and without `collate binary`; a CTE referenced twice with its columns swapped between arms (`select id, a … union all select a, id …` — remap is single-pass, so the swap is handled; pushed and correct); correlated set-operation bodies both decorrelated (hash join) and not (a scalar sub-query with `order by … limit 1`, where the Filter lands on each arm above its Project because of the outer id — the documented `NOTE:` in `readsOnlyProjectInput`); parameter-only conjunct (stays above); `in (select …)` (becomes a semi-join, untouched); an arm with its own `limit` (Filter stays above the limit, correct); a join over a set operation; the Project split with a computed-column conjunct and with an `exists` on a computed column. All matched. The only mismatch was `random() >= 0`, which differs between runs by design (`random()` yields signed integers).
- Updatable-view / write lineage: the only set-operation write lineage is for membership flags (`set-op-branch` sites), which the rule refuses outright. No other write path reads through a set operation's data columns.
- Termination: pushed conjuncts are moved, not copied; a residual re-visited finds the same admission result and returns null. Same for the Project split.

**Tripwire noticed and parked:** REAL `0.0` and `-0.0` are equated by the set comparator. No predicate I tried distinguishes them (`cast(-0.0 as text)` is `'0'`, division by zero is null). Added to the existing value-identity `NOTE:` at `isValueDiscriminating` with the revisit condition.

**Accepted / pessimistic gaps (already carry `NOTE:`s, left as is):** `columnTypesAgree` declines `select null` arms, INTEGER ∪ REAL, and defaulted-BINARY vs declared-NOCASE; `isValueDiscriminating` notes `1` / `1n` / `true` in ANY columns; `readsOnlyProjectInput` refuses grandparent-scope correlations and repeated-column fresh ids. No revisit condition has tripped.

**Evaluation order** across the Project split changes (pushed conjuncts first). SQL does not fix conjunct order and `rule-filter-conjunct-ordering` already reorders; documented in `docs/optimizer-rule-families.md`. No action.

**Tests.**
- `07.7.10-set-op-predicate-pushdown.sqllogic`: each section pins a distinct behaviour (reported shape, expression arm, distinct `union`, both collation-resolution directions, the `union` / `except` representative-choice cases); the implementer confirmed §4 and §5 fail with the respective gate bypassed. Kept.
- `test/plan/predicate-pushdown.spec.ts`: the plan-shape test is the only guard on the reported `INDEXSEEK` outcome; the rows test runs the parameterized form (the sqllogic uses literals). Both kept.
- `filter-selectivity.spec.ts` `keepFiltersAboveSetOperations` helper (the implementer asked for a judgment): kept. Disabling the rule by name states the fixture's intent directly; a fixture relying on a naturally declined conjunct (e.g. a `select null` arm) would silently start pushing if a gate is later relaxed, and the test would then check nothing. Each test builds a fresh database in `beforeEach`, so the disable does not leak.
- `column-origins.spec.ts` and `fuzz.spec.ts` changes are correct and minimal.
- No tests added: no defect found, and the probe queries restate behaviour the sqllogic file already pins.

**Code quality.** New rule file ~200 lines with a long header comment that explains why each gate exists (not narration). `remapColumnRefs` removes the aggregate rule's duplicate. No `any`, no swallowed errors, no resource handling involved. Nothing to change.

**Docs.** Read `docs/optimizer.md` (side-effect table row; pushdown section links to rule families), `docs/optimizer-rule-families.md`, `docs/optimizer-rules.md`, `docs/optimizer-retrieve.md`: all reflect the new behaviour. No stale references to `canPushAcrossProject` / `rewriteOutputToSource` remain outside tickets.

**Performance:** not measured at SiteCAD scale; plan shape (all seeks) is the evidence. No ticket — the plan change is the fix.

**Validation:** `yarn workspace @quereus/quereus lint` clean; full quereus suite 11266 passing, 23 pending, 0 failing.

**Tickets filed:** none.
