description: A filter on a view whose body is a union of several selects is not passed into each select, and a filter that mixes a plain view column with a computed one is not passed below the view's select list at all, so looking up one key through such a view reads every row of every arm. Teach the optimizer to push filters through set operations and to push the plain-column part of a filter below a select list.
architecture: docs/optimizer.md#predicate-analysis-and-pushdown
files: packages/quereus/src/planner/rules/predicate/rule-predicate-pushdown.ts, packages/quereus/src/planner/rules/predicate/rule-set-operation-predicate-pushdown.ts (new), packages/quereus/src/planner/rules/predicate/rule-aggregate-predicate-pushdown.ts, packages/quereus/src/planner/rules/predicate/rule-join-predicate-pushdown.ts, packages/quereus/src/planner/analysis/ (new shared column-ref remap helper), packages/quereus/src/planner/nodes/set-operation-node.ts, packages/quereus/src/planner/analysis/comparison-collation.ts, packages/quereus/src/planner/optimizer.ts, packages/quereus/src/runtime/emit/set-operation.ts (read only — dedup comparator), packages/quereus/test/plan/predicate-pushdown.spec.ts, packages/quereus/test/logic/07.7.10-set-op-predicate-pushdown.sqllogic (new), docs/optimizer-rule-families.md, docs/optimizer-rules.md
----

# Push filters through set operations, and split a filter across a select list

Reported from SiteCAD (its ticket `quereus-a-filter-on-a-view-over-a-union-reads-every-row`). Measured there on 5.10.0, memory store, 3,000 instances (18,006 view rows): `select value from EffectiveParameter where entity_id = ? and name = 'flow'` costs about what `select count(*) from EffectiveParameter` does (≈ 590 ms vs 815 ms).

## The reported shape

```sql
create view EffectiveParameter as
select d.entity_id as entity_id, json_extract(decl.value, '$.name') as name, decl.value as value
from (select s.entity_id as entity_id, s.parameters as parameters from Solid s
      union all select i.entity_id, s.parameters from Instance i join Solid s on s.entity_id = i.prototype_id
      union all select i.entity_id, c.parameters from Instance i join Component c on c.entity_id = i.prototype_id) d
cross join lateral json_each(d.parameters) decl
```

`Solid`, `Instance`, `Component` are keyed by `entity_id`.

## What the plan does today (verified with `query_plan()` on current HEAD)

For `select value from EP where entity_id = 10 and name = 'flow'` the plan is:

```
PROJECT value
  FILTER entity_id = 10 and name = 'flow'          <- stops here (gap 1)
    PROJECT d.entity_id, json_extract(decl.value,'$.name') as name, decl.value
      JOIN CROSS (lateral)
        ALIAS d
          UNIONALL                                   <- would stop here too (gap 2)
            ALIAS s / INDEXSCAN Solid
            UNIONALL
              PROJECT i.entity_id, s.parameters / HASHJOIN (INDEXSCAN Instance, INDEXSCAN Solid)
              PROJECT i.entity_id, c.parameters / HASHJOIN (INDEXSCAN Instance, INDEXSCAN Component)
        ALIAS decl / TABLEFUNCTIONCALL json_each(d.parameters)
```

Two independent gaps:

- **Gap 1 — whole-predicate gate at a Project.** `rule-predicate-pushdown`'s `canPushAcrossProject` moves the Filter below a `ProjectNode` only when *every* attribute the whole predicate reads exists below the Project. `name` is computed (`json_extract(...)`), so `entity_id = 10` is held above too. Confirmed in isolation: `select * from (select entity_id, parameters, entity_id+1 as e2 from Solid) where entity_id = 1 and e2 = 2` scans Solid.
- **Gap 2 — nothing pushes a Filter through a `SetOperationNode`.** `select * from U where entity_id = 10` (U = the three-arm union alone) leaves `FILTER` over `UNIONALL` and every arm scans. Same for `union` (distinct).

Everything else on the path already works once the filter moves (all verified):

- A Filter over the lateral cross join is moved onto the left (`d`) side by `rule-join-predicate-pushdown` — `select … from Solid d cross join lateral json_each(d.parameters) decl where d.entity_id = 1` seeks Solid.
- A Filter over an arm `Project(i.entity_id, s.parameters) / Join(Instance i, Solid s)` reaches `Instance` and the join turns into a seek on `Solid` per row — `… from Instance i join Solid s on s.entity_id = i.prototype_id where i.entity_id = 10` is `INDEXSEEK Instance` + `INDEXSEEK Solid`.

So with both gaps closed every access in the reported query becomes an `INDEXSEEK`.

## Design

### Part A — split the predicate across a Project (`rule-predicate-pushdown.ts`)

Replace the whole-predicate `ProjectNode` arm of `tryPushDown` with a per-conjunct split: `splitConjuncts` (from `analysis/predicate-conjuncts.ts`) the normalized predicate; a conjunct whose dependency set (`collectPredicateAttributeIds`, which already includes sub-query correlation) lies entirely in `project.source.getAttributes()` goes below; the rest stays in a residual Filter above the rebuilt Project. No pushable conjunct → return null (unchanged). All pushable → same result as today. Keep the Project rebuild exactly as it is now (same projections, `child.getAttributes()` passed through so attribute ids are preserved, `preserveInputColumns`). The two existing `NOTE:`s on `canPushAcrossProject` stay true per conjunct — move them with the check.

A conjunct with no column references (`:p > 0`) is pushable vacuously, as today.

Termination: the residual Filter re-visited over the new Project finds no pushable conjunct and returns null.

### Part B — new rule `set-operation-predicate-pushdown` (`rule-set-operation-predicate-pushdown.ts`)

Separate rule, modelled on `rule-join-predicate-pushdown` (same reason it is separate: it splits a predicate and distributes parts per input, rather than sliding one Filter past one node). Fires on `Filter` whose `source` is a `SetOperationNode`. Register in `optimizer.ts` in the Structural pass immediately after `predicate-pushdown`, `phase: 'rewrite'`, `sideEffectMode: 'aware'`.

**Attribute mapping.** A `SetOperationNode`'s data output attributes are its *left* operand's attribute ids verbatim (`buildAttributes`). So:

- the left operand receives the conjunct unchanged;
- the right operand receives the conjunct with each `ColumnReferenceNode` naming data output position `k` replaced by a `ColumnReferenceNode` for `right.getAttributes()[k]` (its id, its type, column index `k`). Ids that are not data outputs of the set operation (an outer query's column, in a correlated body) are left untouched — they resolve from the outer row context the same way below the union.

A nested chain (`A union all (B union all C)`) needs nothing special: the right operand is itself a `SetOperationNode` whose data attributes are B's ids, and the Filter the rule leaves on it is visited next and split again (the top-down pass descends into the rewritten node's children).

Rebuild with `setOp.withChildren([newLeft, newRight])` (routes through `SetOperationNode.create`; alignment is a no-op since a Filter does not change column types, so output ids are preserved).

**Shared remap helper (DRY).** `rule-aggregate-predicate-pushdown.ts` already has `rewriteOutputToSource` — the same walk (replace mapped `ColumnReferenceNode`s, rebuild scalar parents via `withChildren`, never descend relational children). Move it to a shared module in `planner/analysis/` (e.g. `remap-column-refs.ts`, `remapColumnRefs(expr, map: ReadonlyMap<number, { attr: Attribute; columnIndex: number }>)`), and use it from both rules.

**Per-conjunct admission.** A conjunct is pushed into both operands, or stays in the residual above. Keep it above when:

- it has no column references (nothing to gain; keeps the rule from firing on plans it should leave alone — same as the join rule);
- it is not functional (`PlanNodeCharacteristics.isFunctional`);
- it has a relational descendant (`hasRelationalDescendant` in `analysis/scalar-subqueries.ts`) — the remap does not descend into sub-query bodies, so a sub-query reading a union column would keep the left id on the right arm;
- **type agreement fails** — for some data column `k` the conjunct reads, either operand's column `k` differs from the set operation's resolved output column `k` in logical type (compare by identity/name) or in normalized collation name (absent = BINARY). The conjunct was planned against the resolved type; re-pointing it at an operand column with a different collation or logical type would change how it compares (e.g. `union all` of a NOCASE and a BINARY column resolves to no collation, so `x = 'abc'` compares BINARY above, but NOCASE on the NOCASE arm). This also applies to the LEFT operand, whose references the conjunct keeps;
- **for `union`, `intersect`, `except` only — the dedup gate fails.** These operators de-duplicate on all data columns with the set's comparator (`emitSetOperation`'s `createSemanticRowComparator` over the resolved collations and logical types), and keep one representative of each group of equal rows. A predicate that can tell apart two rows the comparator calls equal gives different answers above and below: with a NOCASE column holding `'ABC'` on the left and `'abc'` on the right, `union` above keeps `'ABC'` and `where x collate binary = 'abc'` then returns nothing; pushed into both arms it returns `'abc'`. The same happens with only the left arm filtered (duplicate rows inside the left arm) and on the right arm of `intersect`/`except`. Admit the conjunct only when every data column it reads is *value-discriminating* under the set comparator: resolved collation BINARY or the resolved logical type cannot hold text (`logicalTypeCanHoldText` in `comparison-collation.ts`), AND the logical type has no `semanticOrdering` (JSON and TIMESPAN compare semantically, so two textually different values dedup together). Under that gate, rows the comparator equates carry identical values in every column the conjunct reads, so the conjunct gives them the same answer, and pushing into both arms is sound for all three operators. `union all` does no dedup and skips this gate.

**Whole-node refusals** (return null):

- `setOp.hasSurfacedFlags` — membership-flag columns (`<setop> exists <branch> as <name>`) are computed by probing the operands and carry write-half lineage; leave flagged set operations alone. (A conjunct over a flag column would also fail the "data column" test.)
- `PlanNodeCharacteristics.subtreeHasSideEffects(setOp)` — a filter moved below changes which rows reach a write.

Push into both operands or none: there is no per-operand split, because a conjunct that one operand cannot take has to stay above the set operation for every operand anyway. Pushed conjuncts are moved, not copied (idempotence, as in the join rule).

**The left operand when it is not a Filter target.** If an operand is itself a computed-column `Project` (e.g. the arm `select i.entity_id + 0, …`), the rule still wraps it in a Filter over that arm's output id; whether it sinks further is Part A's decision. That is exactly the ticket's "an arm whose column is an expression: no push into that arm, filter kept above it" — the filter stays directly above that arm, not above the union.

## Edge cases & interactions

- **Expression arm.** An arm whose column `k` is computed (`select i.entity_id + 0 as entity_id`) gets the filter directly above it and scans; the other arms still seek. Verified by the sqllogic rows case (same rows as unfiltered-then-filtered) and by inspection of the plan.
- **NULL / differently typed arm** (`select null as entity_id, …` or an INTEGER arm unioned with a REAL arm → resolved NUMERIC): type agreement fails, conjunct stays above the union. Sound, pessimistic. Put a `NOTE:` at the gate: building the remapped reference with the resolved type instead would recover these, but a column reference whose type disagrees with the attribute it names is a shape other analyses (seek-key collation, key normalizers) do not expect.
- **Collation conflict on `union all`** (NOCASE arm ∪ BINARY arm): declined by type agreement. Rows test in the sqllogic file.
- **NOCASE `union` / `intersect` / `except`** with a `collate binary` predicate: declined by the dedup gate. One rows case each for `union` and `except` in the sqllogic file (the representative-choice failure described above is the case that must not regress). A plain `x = 'abc'` over a NOCASE-resolved column is also declined (NOCASE is not value-discriminating) — acceptable.
- **Membership flags** (`union … exists left as f`): rule declines the whole node. By inspection.
- **Correlated body** (`exists (select 1 from U where U.entity_id = o.id)`): `o.id` is not a data output, remap leaves it; the pushed filter then stops at an arm's Project because `canPushAcrossProject` refuses outer ids (existing `NOTE:` there). Sound; no new test.
- **Conjunct with a sub-query** (`entity_id in (select …)` that survived decorrelation, `exists (…)`): stays above. By inspection.
- **Non-deterministic conjunct** (`random() < 0.5`): stays above. By inspection.
- **Side-effecting arm** (a `returning` sub-plan as an arm): whole-node refusal. By inspection.
- **Evaluation order across Part A's split.** A conjunct pushed below a Project is now evaluated before a computed-column conjunct that stays above. SQL does not fix conjunct evaluation order and `rule-filter-conjunct-ordering` / `rule-join-predicate-pushdown` already reorder this way; no test.
- **Golden plans.** `test/plan/golden-plans.spec.ts` snapshots may change where a filter sat above a union or above a Project mixing plain and computed columns. Inspect each diff: accept (regenerate with `UPDATE_PLANS=true`) only if the new plan is this ticket's intended push; otherwise investigate.
- **Materialized-view maintenance analysis** (`ANALYSIS_DISABLED_RULES` in `core/database-materialized-views-plan-builders.ts`) disables `join-predicate-pushdown` because its shape matchers read the WHERE Filter above a join. Check that no MV shape matcher reads a Filter above a `SetOperationNode` or a mixed Filter above a Project; if one does and `yarn test` regresses there, add the new rule id to that list with the same rationale. (Static grep found no `SetOperationNode` reference in the MV analysis files.)
- **Rule-disable lists in tests** (`test/query-rewrite*.spec.ts` `SHAPE_RULES`, `test/fuzz.spec.ts` `PREDICATE_RULES`): add the new id where `predicate-pushdown` is listed for the same reason (keeping the pristine Filter position / differential coverage), if a test there fails or the list's stated purpose covers it.
- **`AsyncGatherNode` (`async-gather-union-all`)** runs in PostOptimization, after this rule, over the already-filtered arms — no interaction beyond smaller arms.

## Tests

Only these (see the ticket-wide rule on tests paying for themselves):

- **Plan test** in `test/plan/predicate-pushdown.spec.ts`: the reported shape (three tables keyed by `entity_id`, the three-arm `union all` view with the lateral `json_each` and the computed `name` column), query `select value from EP where entity_id = :id and name = 'flow'`. Assert every access node in `query_plan()` is an `INDEXSEEK` (no `SEQSCAN` / `INDEXSCAN`), and that `Solid`, `Instance` and `Component` each appear under an `INDEXSEEK`. Also assert the returned rows.
- **Rows test** `test/logic/07.7.10-set-op-predicate-pushdown.sqllogic`, each case comparing the filtered view against the expected rows (which equal the unfiltered view filtered afterwards):
  - the three-arm `union all` view with lateral `json_each`, filtered by `entity_id` and `name`;
  - a `union all` with one expression arm (`select i.entity_id + 0, …`);
  - a `union` (distinct) over keyed tables filtered by key (pushes);
  - `union all` of a NOCASE column and a BINARY column with `where x = 'abc'` (must not change rows);
  - NOCASE `union` with `'ABC'` left and `'abc'` right, `where x collate binary = 'abc'` → no rows;
  - NOCASE `except` with duplicates differing only in case inside the left arm, `where x collate binary = <the non-first spelling>` → no rows.

## TODO

- Move `rewriteOutputToSource` from `rule-aggregate-predicate-pushdown.ts` to a shared `planner/analysis/` helper; switch the aggregate rule to it.
- Part A: per-conjunct split in `rule-predicate-pushdown.ts`'s Project arm; update the file header comment.
- Part B: `rule-set-operation-predicate-pushdown.ts` with the admission gates above (type agreement, dedup gate for distinct operators, functional, no sub-query, no column-free conjunct; whole-node refusals for flags and side effects); `NOTE:` on the type-agreement gate as described.
- Register `set-operation-predicate-pushdown` in `optimizer.ts` right after `predicate-pushdown` (Structural, rewrite, `sideEffectMode: 'aware'`, comment stating what it moves).
- Plan test and sqllogic file above.
- Docs: add a bullet to `docs/optimizer-rule-families.md` § Predicate Analysis and Pushdown (Project split; set-operation push with its two gates and why), an entry in `docs/optimizer-rules.md`, and update the "Slides Filter past …" lists where they enumerate what pushdown crosses (`docs/optimizer.md` § Predicate analysis and pushdown points at rule-families — keep that pointer valid). Update the sideEffect table row for `predicate/` in `docs/optimizer.md` (~line 658) to include the new rule.
- `yarn build`, `yarn test` (quereus), `yarn lint`; inspect golden-plan diffs as described.
