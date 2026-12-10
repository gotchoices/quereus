description: Fixed a crash where a query listing another column of the same table inside an IN list, such as "where x in (t, 'junk')", failed with an internal planner error instead of returning rows; the list is now checked row by row.
architecture: docs/invariants.md#opt-061--a-seek-key-never-references-a-column-of-the-table-being-sought
files: packages/quereus/src/planner/analysis/constraint-extractor.ts, packages/quereus/test/logic/07.9-in-value-list.sqllogic, packages/quereus/test/logic/15.1.4.1-datetime-comparison-normalization-index.sqllogic, packages/quereus/test/plan/or-collapsed-in-value-exprs.spec.ts, packages/quereus/test/fd-derived-key-bag-overclaim.spec.ts, docs/invariants.md, docs/optimizer-rule-families.md
----

# An IN list naming a column of the table being sought

## What was wrong

An IN list could be accepted as an index constraint even when one of its members was a column of the very table being filtered. Such a value is unknown until a row of that table is read, so it can never be an index lookup key; `IndexSeekNode`'s constructor correctly refused the plan and the query failed with an internal planner error instead of running. The comparison and `BETWEEN` spellings never had the defect — both route their value side through `classifyValueBinding`, which refused an own-row value — but the IN path did not call it.

## What was built

One rule, in `packages/quereus/src/planner/analysis/constraint-extractor.ts`:

- `valueReadsConstrainedRow(valueExpr, tableInfo)` — true when any column reference in a value expression, at any depth and through casts, is an attribute of the constrained table. Reuses `collectColumnRefAttributeIds`.
- `classifyValueBinding` calls it instead of testing the cast-unwrapped top node inline, so the comparison and `BETWEEN` spellings share the rule rather than carrying their own copy.
- `extractInConstraint` declines the **whole** list when any member reads the constrained row. An IN is a disjunction, so seeking the other members would drop rows that match only the own-row member. The conjunct lands on the residual list and is checked per row. Gated on `!allLiteral`, so all-literal lists skip the walk.

`assertSeekKeysRowIndependent` in `table-access-nodes.ts` stays the backstop (the implement ticket's Decision 5). The OR collapses were not touched — they only copy value expressions out of constraints the two patched producers emit, so they inherit the rule.

Docs: `docs/invariants.md` OPT-061 now states the extraction-side rule alongside the node-constructor backstop, with a `code:` pointer to `valueReadsConstrainedRow`; `docs/optimizer-rule-families.md` § Predicate Analysis and Pushdown gained an *Own-row rule* sub-bullet naming the rule, why an IN declines whole, and the tests that pin it.

## Tests

- `test/logic/07.9-in-value-list.sqllogic`, `t4` / `t5` block — one statement per route to the failure: the member being the tested column itself (single-member IN read as an equality), a member inside a converting cast, the OR-merged list, the composite-key seek keeping its leading-column seek, and the OR-of-whole-keys with a single-member list.
- `test/logic/15.1.4.1-datetime-comparison-normalization-index.sqllogic` § 4 (`smi`) — the reported reproduction, as the indexed twin of 15.1.4's unindexed `sm`, NULL member included.
- `test/plan/or-collapsed-in-value-exprs.spec.ts` — the boundary control: a member read from an *enclosing* query's row is a different table instance with different attribute ids, so the inner IN still plans an `IndexSeek`.

## Review findings

Read the `ticket(implement): bug-in-list-naming-sought-tables-column-fails-to-plan` diff first, then the whole of `constraint-extractor.ts` around it, every consumer of `PredicateConstraint`, and the two docs.

### Checked, nothing found

- **Soundness of the one-line decline.** The `!allLiteral` short-circuit is safe: `isLiteralConstant` only admits a `LiteralNode` (it goes through `planTimeLiteralValue`), and a `LiteralNode` has no column-reference children, so an all-literal list cannot hold one.
- **Completeness across producers.** The four constraint producers are `extractBinaryConstraint` and `extractBetweenConstraints` (both through `classifyValueBinding`), `extractInConstraint`, and `extractNullConstraint` (no value side). Both comparison producers gate on `isLiteralConstant || isDynamicValue` *before* calling `classifyValueBinding`, so the shared helper sees every value side that can become a seek key. The three OR collapses only copy expressions out of constraints those producers emit, and `tryExtractOrBranches` aborts the whole collapse when any branch yields zero constraints, so a declined branch cannot be silently dropped from a disjunction.
- **`NOT IN` needs no second patch.** The parser builds `unary NOT` over an `InNode`, so `extractInConstraint` never sees it. (`mapOperatorToConstraint`'s `'NOT IN'` arm has no producer; pre-existing and out of scope.)
- **A declined IN is residual, not silently dropped.** `extractFromExpression` calls `addSupportedPart` only when a constraint was produced, so the predicate is never marked pushed-below-`Retrieve` while unenforced — the failure mode that would have turned a planner error into a wrong answer.
- **The non-seek consumers degrade conservatively.** `FilterNode.computePhysical` uses constraints only for covered-key detection, and `change-scope.ts`'s `extractRowKeyValues` returns `[]` (→ `full` / `groups` scope) when a key column has no matching constraint. Removing a constraint can only weaken a claim.
- **Decision 2, the handoff's first flagged gap, is closed.** The comparison path's move to the shared helper is equivalent by reading — `unwrapCastForBindingKind` yields only a parameter or a column reference, and a `CastNode` has one operand, so the full-depth walk and the old top-node test see the same reference — *and* it is pinned by an existing test: with the `classifyValueBinding` call removed, `test/fd-derived-key-bag-overclaim.spec.ts` "site 4 control" fails with the named internal planner error. It is not merely "the full run passed".
- **The new tests bite.** Commenting out the IN decline reproduces the internal planner error from the new logic cases; restored and re-verified.
- **Expected rows re-derived by hand**, three-valued logic and the NULL members included; `smi`'s answer agrees with 15.1.4's unindexed `sm`.
- **Probed by running, not reading** (throwaway spec, deleted): `update` and `delete` with an own-row IN member, which the handoff listed but left untested; a list mixing an *outer* and an own-row member (`b.i in (a.i, b.id)`), which must decline whole; a single-member own-row IN on a secondary unique index; a `BETWEEN` with an own-row bound; and plan-shape assertions that the own-row IN plans no `IndexSeek` while the enclosing-row control still does. All correct.
- **The control test does assert what its comment claims.** `or-collapsed-in-value-exprs.spec.ts`'s `col()` helper requires an `IndexSeekNode` in the plan before running rows, so the new case pins the seek and not just the row count.

### Major findings

None. The change is one conservative decline in one extraction path; every consumer falls back to a residual filter or a weaker claim, and I could not construct an input where it refuses something legitimately seekable — the enclosing-query reference is the boundary case, and it still seeks. Nothing reached the filing bar, so no tickets were filed.

### Minor findings, fixed in this pass

- The new *Own-row rule* bullet in `docs/optimizer-rule-families.md` named no pinning tests, while the sibling *Wrapper rule* bullet names both of its — the asymmetry would send the next reader hunting. Added the four pointers.
- `test/fd-derived-key-bag-overclaim.spec.ts`'s site-4 control is the only in-tree guard for the comparison spelling of the own-row rule, and nothing at that site said so; someone relaxing it for FD reasons would silently remove OPT-061's comparison coverage. Added a comment stating what else that assertion holds up.
- `tickets/backlog/debt-oversized-source-files.md` recorded `constraint-extractor.ts` at 1,695 lines (2026-09-01); it is 1,905 (`wc -l`, 2026-12-09), +12 from this ticket. Updated that entry — the file is already an arm of that theme ticket, so nothing new was filed.

### Tests

None added, and none cut. Both spellings of the rule are pinned (the IN spelling by the new logic cases, verified to bite; the comparison spelling by the FD control). The implementer's three additions each pin a distinct route and none restates the implementation or verifies a mock, so all were kept.

### Considered and deliberately not acted on

- **`computeCoveredKeysForConstraints` (handoff gap 2).** Confirmed the fix removes a latent *wrong* functional dependency, not just the planner error: `k in (k)` used to read as pinning the key, because `correlated` is false for an own-row member, so a filter over it could claim "at most one row". Still no before/after observation is available — in-tree every key column carries an index, so the planner error fires before the claim can be seen, and manufacturing a keyed-but-unindexed column to expose it would be contrivance with no user-visible behaviour behind it. Left untested on purpose; the direction is strictly conservative.
- **The join-output `TableInfo` case (handoff gap 3).** Read rather than run: when `FilterNode` builds its `TableInfo` from a join output, a member from either joined side now yields no constraint — the same thing `=` already did there, and in that shape the old reading was the wrong ≤1-row claim above. No change needed.
- **No tripwire for the double walk** `classifyValueBinding` now does (`valueReadsConstrainedRow`, then `bindingReferencesOuterTable`, each allocating an attribute-id array). Value sides `isDynamicValue` admits are one to three nodes, so there is no condition to trip, and merging the predicates would cost readability at three call sites for no measurable gain. Not recorded at the site, because a reader meeting it needs no warning.
- **`debt-or-in-collapse-drops-correlated-flag`** re-read and still accurate — `collapseBranchesToIn` omits `correlated` while `tryCollapseToTupleIn` copies it. Untouched, as the implement ticket decided.
- **Mixed tabs and two-space indentation inside `constraint-extractor.ts`** is pre-existing and whole-file; the new code matches the local style at each site. Not this ticket's to normalize.
- **`docs/invariants.md` is 14 words from its 12,000-word cap**, so OPT-061 gained no `guard:` pointer to the new logic files; the rule-families bullet carries them instead. `docs:check` reports the cap on every run.
- **No conditional or speculative findings surfaced**, so no tripwire was added anywhere.

## Validation

`yarn build` clean. `yarn lint` clean. `yarn docs:check` passes. `yarn test` (whole monorepo) exit 0. `yarn workspace @quereus/quereus test` — 11317 passing, 23 pending. `yarn workspace @quereus/quereus test:store --grep "07.9-in-value-list|15.1.4"` — 3 passing.
