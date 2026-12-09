description: A query that looks up rows of a view by a column of the row it is currently on now reads one key from the underlying table instead of the view's whole table, even when the view calculates one of its columns. It already behaved that way for a lookup against a fixed value.
architecture: docs/optimizer-rule-families.md#predicate-analysis-and-pushdown
files:
  - packages/quereus/src/planner/rules/predicate/rule-predicate-pushdown.ts   # `pushAcrossProject` + `canPushBelowProject` (the three-way gate)
  - packages/quereus/test/plan/predicate-pushdown.spec.ts   # the plan test ("pushes a correlated predicate through a view that also computes a column")
  - packages/quereus/test/optimizer/predicate-pushdown.spec.ts   # the two guards on the refusal side — unchanged, still passing
  - docs/optimizer-rule-families.md   # l.157 bullet, restated as the three-way classification
  - docs/optimizer-rules.md   # l.51 `rulePredicatePushdown` summary — brought up to date during review
  - packages/quereus/src/planner/optimizer.ts   # l.315 registration comment — brought up to date during review
repro: verified
----

# What shipped

`rule-predicate-pushdown` moves a `Filter` below a `Project` one conjunct at a time. The gate was two-valued — every attribute id the conjunct needs had to exist in the Project's *input*, or the conjunct stayed above — so a correlated reference onto an enclosing query's row (an id the Project neither produces nor consumes) failed it. A view that computes a column keeps its `Project` in the plan, so such a lookup scanned the whole view once per outer row; a view that computes nothing has its identity projection elided and seeked.

`readsOnlyProjectInput` is replaced by `canPushBelowProject`, which sorts each id into three kinds:

- **in the Project's input** — safe, as before (attribute ids survive the move).
- **defined somewhere in the Project's subtree but not in its input** — refuse, as before. This is the computed or re-aliased column's own output id, or an attribute of a deeper node the Project does not expose; pushing below the node that mints the id strands the reference at runtime with "No row context found for column …".
- **defined nowhere in the Project's subtree** — a genuine outer-scope correlated reference. Now allowed. A `Project` is not a correlation boundary: the reference resolves by attribute id off the live runtime context stack, and moving the `Filter` from just above the `Project` to just below it does not change which outer row context is installed.

`collectDefinedAttrIds(project)` (from `planner/analysis/equi-correlation.ts`) separates the second kind from the third in one walk, computed lazily behind a closure — only a conjunct carrying an id from outside the Project's input pays for it.

Plan shape for `select o.oid, (select v.name from vb v where v.id = o.oid) from o` over `create view vb as select id, x, name, x * 2 as twice from a`:

| | spine under the sub-select's Alias |
| --- | --- |
| before | `FILTER[v.id = o.oid]` > `PROJECT[id, x, name, x*2 as twice]` > `INDEX SCAN a` |
| after | `PROJECT[…]` > `INDEX SEEK a USING primary` (no residual `FILTER`) |

Implemented in `ticket(implement): bug-correlated-filter-not-pushed-into-view-with-computed-column`. Docs updated there: the first `NOTE:` at the site (the three-way classification and the reason the outer-scope kind is safe), the module-header "Across Project" bullet, the `pushAcrossProject` docstring, and the `docs/optimizer-rule-families.md` l.157 bullet, whose "pessimistic in one documented direction" claim for this gate is retired. The aggregate rule's blanket refusal and the repeated-column case remain as the named pessimism; `rule-aggregate-predicate-pushdown` was deliberately left alone (its refusal has a different and still-valid reason — `remapColumnRefs` skips relational children).

# Review findings

**Correctness of the third kind — checked by differential probe, nothing found.** The whole change rests on "a `Project` is not a correlation boundary", which is an argument about the runtime's context discipline rather than something one test proves. I probed it directly: a throwaway spec ran 22 shapes twice — once with the shipped gate, once with the old two-valued gate restored in place — and compared both result rows and full plan trees. **Rows were byte-identical across all 22.** Shapes covered: the plain correlated view lookup; a conjunct split across the gate (`v.id = o.oid and v.twice > 10`); selecting the computed column while filtering on a plain one; a conjunct mixing a kind-2 id and a kind-3 id (`v.twice = o.oid * 10` — correctly refused, nothing pushed); `exists` / `not exists` / select-list `exists` / correlated `in`; a correlated predicate on an **unindexed** column (no seek available — the filter lands below the Project and the rows stay right); a grandparent-scope correlation two levels up; duplicate outer key values (a stale seek binding would have shown here); an aggregate over the correlated view; a view over a view, both computing columns; the same shape written as nested inline sub-selects; `left join` against the computed view; `distinct` and `limit` inside the correlated sub-select; an `or` conjunct `splitConjuncts` cannot break apart; a view whose plain column is filtered while a **window** function is computed below (`row_number()` still ranked over the unfiltered set — the push stops at the `WindowNode`, as it must); two correlations at two nesting levels in one predicate; and a view whose body is a join. 13 of the 22 plans changed, and **every change is an improvement** — `FILTER` + `INDEXSCAN` collapsing to `INDEXSEEK`, or the filter sinking below the Project to sit directly above a Window / StreamAggregate / HashJoin. No plan got worse. Probe deleted; the tree is clean.

**Verified by reading, nothing found:** the second `NOTE:` (a column the Project *repeats*) is still accurate — `select id as x, id as y` mints a fresh id at the second position which lands in the Project's own output, hence in the refuse kind. `emit/project.ts` installs only its output and source descriptors, neither of which can hold a kind-3 id, so the move cannot shadow the outer reference. The cache rules are unaffected: `rule-scalar-subquery-cache` gates on the whole scalar sub-query being uncorrelated (it is not, in either shape) and `rule-nested-loop-right-cache` reaches the correlated predicate wherever in the subtree it sits. `rule-subquery-decorrelation` is if anything better served — `extractExistsCorrelation` skips `Project` / `Alias` and *then* expects a `Filter`, so it matches the new `Project(Filter(scan))` as readily as the old `Filter(Project(scan))`, and over the bare scan rather than the Project.

**Tripwire recorded (1), not filed as a ticket.** The implementer's handoff argues `collectDefinedAttrIds` "cannot wrongly admit a conjunct" because descending into scalar children makes its set a *superset*. That is true of the scalar direction but incomplete: the walk covers `getChildren()` only, while the sibling walk in `cache/correlation-detector.ts` (`collectDefinedAttributes`) deliberately covers `getRelations()` as well and documents why. A node exposing a relational input *only* through `getRelations()` would hide the ids it mints, and the gate would read them as outer-scope and admit the conjunct — the unsafe direction. It is unreachable today: every such node is DML/DDL (`InsertNode` / `DeleteNode` / `DmlExecutorNode` / `ConstraintCheckNode` hide their `TableReference` per OPT-009) and `tryPushDown` has already declined on `subtreeHasSideEffects`, while `LensAuxiliaryAccessNode.auxScan`'s fresh ids are nameable by no predicate until `rule-lens-auxiliary-access` splices them — and that rule is registered ahead of this one. Parked as a `NOTE:` at the `collectDefinedAttrIds(project)` call site, with the condition that would make it real.

**Minor findings, fixed in this pass (5):**

- `docs/optimizer-rules.md` l.51 still carried the two-valued description ("conjuncts reading only the Project's input go below") — a doc the implement ticket's `files:` list never named. Restated.
- The `optimizer.ts` l.315 registration comment said the same thing. Restated.
- The call-site comment in `tryPushDown` ("the conjuncts that read only the Project's input go below") was stale for the same reason; it now points at `canPushBelowProject` rather than restating the rule a fourth time.
- `pushAcrossProject`'s docstring read "each conjunct `canPushBelowProject` admits moves into a Filter" — garbled. Reworded.
- The module header's "a computed column's id above all" was doing flourish where it needed to be plain. Reworded, and one clause added inside `canPushBelowProject` recording that the check order is load-bearing: `definedBelow()` *contains* the Project's input, so taking the first kind before the second is semantics, not an optimization.

**Tests: none added, none cut.** The implementer's one new plan test is the reproduction of the fixed defect at the layer the defect lives on (plan shape — rows were correct before and after), so it meets the bar and stays. The refusal side already has row coverage (`test/logic/07.7.8-correlated-ref-to-computed-column.sqllogic`) and two plan-shape guards in `test/optimizer/predicate-pushdown.spec.ts`; I read both and they pin the boundary this change must not cross, unchanged. Nothing further was added because the review found no defect to reproduce and no unverified contract — the third kind's soundness was established by the 22-shape differential above, which is broader than any test worth carrying for the long term.

**Major findings: none.** The one issue in the unsafe direction (the `getRelations()` gap) is gated unreachable by `subtreeHasSideEffects`, which makes it conditional, not a latent defect — so it is a tripwire by the stated rule, not a ticket.

**Hygiene: nothing to report.** `rule-predicate-pushdown.ts` is 230 lines (`wc -l`), well under the sizes `backlog/debt-oversized-source-files` tracks. The comments added are all *why* — the safety argument for each of the three kinds, the laziness rationale, the check-order constraint — with no statement narration. The three-way classification is now stated in three places (module header, function docstring, architecture doc); the neighbouring bullets in `docs/optimizer-rule-families.md` are written at the same density, so this matches house style rather than diverging from it.

**Performance: not measured as a planner-time delta, and the claim is left weak.** One extra subtree walk per `Project` per rule firing, paid only when a conjunct carries an id from outside the Project's input. Full-suite wall clock is unchanged within noise (6m either side). `collectPredicateAttributeIds` already carries its own unmeasured-cost `NOTE:` in `analysis/predicate-dependencies.ts`; this does not make it worse.

**Suites:** `yarn workspace @quereus/quereus run test` — 11309 passing, 23 pending, 0 failing, golden plans included. `yarn lint` — clean across every workspace (it includes the `tsconfig.test.json` type pass over quereus's test files). `yarn test:store` not run: the change is planner-only and storage-module independent, and that path is the slower LevelDB re-run of the same logic tests.
