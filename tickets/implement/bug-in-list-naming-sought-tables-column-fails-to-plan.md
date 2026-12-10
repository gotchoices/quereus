description: A query whose IN list names another column of the same table, such as "where x in (t, 'junk')", fails with an internal planner error whenever the filtered column has an index or is a key, instead of returning rows; such a list must be checked row by row so the query runs.
files:
  - packages/quereus/src/planner/analysis/constraint-extractor.ts        # add `valueReadsConstrainedRow` beside `bindingReferencesOuterTable` (~l.361); call it from `classifyValueBinding` (~l.469) and `extractInConstraint` (~l.553); refresh four comments
  - packages/quereus/test/logic/15.1.4.1-datetime-comparison-normalization-index.sqllogic   # new section 4: the indexed twin of 15.1.4's `sm` case (the ticket's reproduction)
  - packages/quereus/test/logic/07.9-in-value-list.sqllogic              # one statement per further route to the same failure (key columns, no index DDL needed)
  - packages/quereus/test/plan/or-collapsed-in-value-exprs.spec.ts       # one control: a list member read from an enclosing query's row still plans an index seek
  - docs/invariants.md                                                   # OPT-061: replace the prose, add one `code:` pointer (the file is 7 words under its cap — the edit must not grow it)
  - docs/optimizer-rule-families.md                                      # § Predicate Analysis and Pushdown: state the own-row rule under Constraint Extraction
  - packages/quereus/src/planner/nodes/table-access-nodes.ts             # NOT changed — `assertSeekKeysRowIndependent` (~l.445) is the plan check that reports the bug and stays as the backstop
difficulty: easy
repro: verified
----

Filed from the lamina board (lamina tracker `quereus-in-list-naming-a-sibling-column-fails-to-plan`). Lamina offers every ordinary column as an index, so `test/logic/15.1.4-datetime-comparison-normalization.sqllogic` line 197 fails there; nothing lamina-specific is needed here beyond the fix.

# Terms used below

- **Seek key**: a value the engine looks up in an index. It is computed before any row of that table is read.
- **Residual filter**: a condition that is not turned into an index lookup and is instead checked on each row after the row is read.
- **Constraint**: the record the constraint extractor (`constraint-extractor.ts`) makes from one condition — "column C compared with value V" — which the access-path rule may turn into a seek key. The value side is carried in `PredicateConstraint.valueExpr`.
- **Own-row value**: a value expression that mentions a column of the very table the constraint is on. It is unknown until a row is read, so it can never be a seek key.

# What is wrong

`extractInConstraint` accepts an IN list as a constraint when every member is a literal, a parameter, or a column reference (possibly inside a cast) — a column reference *from any table*, including the table being filtered. The access-path rule then uses the members as seek keys, and the plan check in `IndexSeekNode`'s constructor (`assertSeekKeysRowIndependent`) correctly refuses the plan. The statement fails instead of falling back to a residual filter.

The comparison and BETWEEN spellings do not have this defect: both go through `classifyValueBinding`, which returns `null` ("stays residual") for an own-row value. The IN path never calls it.

# Reproduction (run against current source, memory module)

```sql
create table sm (k integer primary key, x text null, t datetime null);
create index ix on sm (x);
insert into sm values (1, 'junk', '2020-01-01T00:00:00Z'), (2, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z');
select k from sm where x in (t, 'junk');
```

Observed: `Internal planner error: seek key on sm via index "ix" references that table's own column "t" (attribute 17). Seek keys are evaluated before any row of the table is read, so a key may reference other relations but never the table being sought. Offending key: t`. Expected `[{"k":1}]`, which is what the same statement returns on the same table without the index (`15.1.4-datetime-comparison-normalization.sqllogic` lines 196-197).

The same error was observed for every one of these, each of which reaches the plan check through a different function of the access-path rule (`rule-select-access-path.ts`) but starts from the same accepted IN constraint:

| Statement (table and index as noted) | Route to the seek key |
| --- | --- |
| `x in (t, 'junk')`, `x in (k, 'junk')`, `x in (cast(t as text), 'junk')`, `x in (?, t)` on a single-column index | multi-value IN seek (`seekKeys = inConstraint.valueExpr`, ~l.832) |
| `k in (k)` on the primary key, `v in (v)` on a `unique` column | single-member IN treated as an equality (`equalitySeekKey`, ~l.1658) |
| `v in (w, 1) or v = 9` | the OR is merged into one IN that copies the members (`collapseBranchesToIn`, extractor ~l.914) |
| `a = 1 and b in (w, 2)` on `primary key (a, b)` or an index `(x, y)` | composite seek (`columnDimension`, ~l.1480) |
| `(a = 1 and b in (w)) or (a = 2 and b = 2)` on `primary key (a, b)` | key-list seek built from the single-member IN (`tupleComponentOf`, extractor ~l.818) |
| `update … where x in (t, 'junk')`, `delete … where x in (t, 'junk')` | same as the first row |
| `select (select count(*) from p b where b.i in (a.i, b.id)) from p a` | same as the first row, inside a correlated subquery |

A sweep over all 144 pairs of column types (`integer`, `real`, `text`, `blob`, `boolean`, `numeric`, `any`, `date`, `time`, `datetime`, `timestamp`, `json`), 40 rows per table, both columns indexed, gave: `a in (b, <literal>)` fails for 133 pairs and `a in (b)` for 122. The pairs that do not fail are those where the plan builder wraps the tested column in a converting cast, so the IN is not a bare-column IN and is never extracted.

## The `or` spelling is not a second arm

The fix ticket said the `or` spelling "plans fine for most column types". In the same 144-pair sweep, none of these failed for any pair: `a = b or a = <lit>`, `b = a or <lit> = a`, `a > b or a < <lit>`, `b < a or <lit> > a`, `a = b`, `a between b and <lit>`, `(a = b and k = 1) or (a = <lit> and k = 2)`. The reason: the test that accepts a value side as "dynamic" (`isDynamicValue`) and the test that rejects an own-row value (`classifyValueBinding`) both strip every cast with the same helper (`unwrapCastForBindingKind`), so whatever is accepted is inspected the same way. The stricter `unwrapCast` used on the *column* side only makes fewer comparisons extractable. The reversed pattern in `extractBinaryConstraint` (`(literal || dynamic) = column`, ~l.407) also ends in `classifyValueBinding`. The predicate normalizer's own OR-to-IN rewrite (`predicate-normalizer.ts` `tryCollapseOrToIn`) only merges literal equalities. So the only way an own-row value reaches a seek key is the IN path.

# Root cause

`packages/quereus/src/planner/analysis/constraint-extractor.ts`:

- `extractInConstraint` (~l.553): `allUsable` (~l.571) is `isLiteralConstant(v) || isDynamicValue(v)` for every member, and `isDynamicValue` (~l.1215) is true for any cast-wrapped column reference. There is no own-row test. `correlated` (~l.597) is computed only from members that reference *other* tables.
- `classifyValueBinding` (~l.469) holds the own-row test (~l.480) inline, as a test of the cast-unwrapped top node, so only its two callers (comparison, BETWEEN) get it.

Every producer of a constraint with a value expression, and whether an own-row value can reach it:

| Producer | Own-row value reachable today? |
| --- | --- |
| `extractBinaryConstraint` (~l.381), both operand orders | No — `classifyValueBinding` returns null |
| `extractBetweenConstraints` (~l.513) | No — same |
| `extractInConstraint` (~l.553) | **Yes — the defect** |
| `collapseBranchesToIn` (~l.914) | Only by copying an IN branch's members |
| `tryCollapseToTupleIn` / `tupleComponentOf` (~l.850 / ~l.818) | Only from a single-member IN branch |
| `tryCollapseToOrRange` / `branchToRangeSpec` (~l.1039 / ~l.992) | No — an IN branch is not a range, so the collapse declines |
| `extractNullConstraint` (~l.606) | No value expression |

All `PredicateConstraint` objects are created in this file (`grep "sourceExpression:"` under `packages/quereus/src` finds no other producer), and all seek keys are built from them in `rule-select-access-path.ts`; `rule-monotonic-range-access.ts` only copies an existing seek's keys, and `index-nested-loop.ts` runs a synthesized `inner.col = outer.col` through the same extractor. No other package constructs a seek. So there is no route to the plan check that bypasses the extractor.

A second consumer is affected by the same accepted constraint, by reading the code (not observed, because in-tree every key column has an index and the planner error fires first): `computeCoveredKeysForConstraints` (~l.1451) counts a single-member IN as an equality that pins a key column unless it is marked `correlated`, and an own-row member is not marked. So `k in (k)` on a primary key would be taken as "at most one row". `FilterNode.computePhysical` (`planner/nodes/filter.ts` ~l.195) and `change-scope.ts` read that result. This is why the fix belongs in the extractor and not in the access-path rule.

# Design (settled)

**The invariant.** A value expression in a constraint never reads the constrained table's own row. It is enforced where constraints are extracted, by one predicate that every extraction path with a dynamic value calls.

**Decision 1 — one helper, a free-reference walk.** Add next to `bindingReferencesOuterTable` (~l.361), which is its mirror image:

```ts
/**
 * True when a value expression reads the constrained table's own row: some column
 * reference in it, at any depth, is one of `tableInfo`'s attributes. Such a value is
 * unknown until that row is read, so it can never be a seek key and the predicate
 * that carries it must stay a residual filter.
 */
function valueReadsConstrainedRow(valueExpr: ScalarPlanNode, tableInfo: TableInfo): boolean {
	return collectColumnRefAttributeIds(valueExpr).some(id => tableInfo.columnIndexMap.has(id));
}
```

`collectColumnRefAttributeIds` is already imported. Rejected: keeping the test as "is the cast-unwrapped top node an own column" — it is equivalent today only because `isDynamicValue` admits nothing but cast-wrapped parameters and column references, and it would silently stop being right the day `isDynamicValue` admits an expression such as `t || ''`.

**Decision 2 — `classifyValueBinding` calls the helper.** After the literal early return, `if (valueReadsConstrainedRow(valueSide, tableInfo)) return null;`, then classify `bindingKind` from the cast-unwrapped node as now (`parameter`, else `correlated` for a column reference — now necessarily another table's — else `expression`). The inline `tableInfo.columnIndexMap.has(...)` test goes away. No behaviour change for the comparison and BETWEEN paths.

**Decision 3 — `extractInConstraint` calls the helper and declines the whole IN.** Directly after `if (!allUsable) return null;` (~l.572): `if (!allLiteral && expr.values.some(v => valueReadsConstrainedRow(v, tableInfo))) return null;`. The `!allLiteral` gate skips the walk for all-literal lists, which have no column references. A `null` return makes `extractFromExpression` (~l.253) push the IN conjunct onto its residual list: inside an AND the other conjuncts are still extracted; inside an OR the branch has a residual, so `tryExtractOrBranches` (~l.753) declines the whole OR. Rejected: pushing the seekable members and filtering the rest — an IN is a disjunction, so a row matching only the own-row member would be lost by the seek. Rejected: routing each member through `classifyValueBinding` — it builds a binding object per member that the IN constraint's shape (one value array with `undefined` placeholders, `bindingKind: 'mixed'`) does not use.

**Decision 4 — the OR collapses are not changed.** `collapseBranchesToIn`, `tupleComponentOf` and `branchToRangeSpec` only copy value expressions from branch constraints the two paths above produced, so they inherit the rule.

**Decision 5 — the plan check stays exactly as it is.** `assertSeekKeysRowIndependent` in `table-access-nodes.ts` is the backstop that reported this; do not weaken, move or special-case it. Rejected: making the access-path rule skip a constraint whose value reads the sought table — the false key-coverage reading above would remain, and the storage module would still be offered an IN it must not use.

**Decision 6 — out of scope.** `debt-or-in-collapse-drops-correlated-flag` (backlog) is a different defect at a neighbouring site: the merged IN loses its mark for references to an *outer* row. Leave it its own ticket.

Comments to bring in line while there (same file): the `valueExpr` doc on `PredicateConstraint` (~l.71) should name the helper as what upholds "cannot mention that table's own columns"; `classifyValueBinding`'s doc should say the IN path shares the test; `isDynamicValue`'s doc ("a column reference from any table (correlation handled later)") should say own-table references are refused by `valueReadsConstrainedRow` in the caller; the comment `// IN list → IN constraint (literals only)` (~l.294) is stale — lists with parameters and other-table columns are accepted.

## Verified with a prototype

Decision 3's one line was applied in memory to the loaded extractor (a loader hook; the repository file was not touched) and the statements above re-run. Every statement planned and returned the rows the unindexed table returns; the 144-pair sweep reported no error; `a = 1 and b in (w, 2)` kept its seek on the leading column with `b in (w, 2)` as a filter above it; and a member read from an enclosing query's row still planned an index seek (see the control below). Decision 2 was not prototyped; it is argued equivalent by reading.

## Edge cases & interactions

- **NULL in the own-row member.** `x in (t, 'junk')` with `t` NULL: true when `x = 'junk'`, otherwise NULL (row excluded). Verified by the 15.1.4.1 test below (rows 3 and 4).
- **Member is the tested column itself** (`k in (k)`): every row with a non-NULL `k`. Verified by the 07.9 test.
- **Member wrapped in a converting cast** (`cast(w as real)`): the walk sees through it. Verified by the 07.9 test; this is the case a top-node-only test would need a separate unwrap for.
- **Member is an expression over an own column** (`t || ''`): already not extracted (`isDynamicValue` is false). By inspection; the walk keeps it right if that ever changes.
- **Parameter beside an own column** (`x in (?, t)`): whole IN residual. By inspection (same line); observed with the prototype.
- **IN inside an AND**: only the IN conjunct becomes residual, the rest still seek. Verified by the composite 07.9 test.
- **IN inside an OR**: the whole OR becomes residual. Verified by the two OR statements in the 07.9 test.
- **Legitimate correlated member must still seek.** `select (select count(*) from p b where b.i in (a.i, 30)) from p a` — `a.i` belongs to another instance of the table, with different attribute ids, so it is not an own-row value. Verified by the plan-spec control below.
- **Same table on both sides of a correlated subquery, one member from each** (`b.i in (a.i, b.id)`): residual. By inspection; observed with the prototype (rows `1, 1, 1` on the plan spec's table `p`).
- **Join condition with an other-table member** (`o join sm on sm.x in (o.w, 'other')`): plans as a join over two scans before and after (observed; the index-nested-loop rule only seeks on equalities), so nothing to regress.
- **Callers that pass a wider "constrained table".** `FilterNode.computePhysical` builds its `TableInfo` from the filter's source, which may be a join output; there a member from either joined table reads the constrained relation's row, and the IN now yields no constraint — what `=` already does in that context. By inspection.
- **Push-down placement.** `rule-predicate-pushdown.ts` and `rule-grow-retrieve.ts` push only the part of a predicate the extractor reports as supported; an own-row IN is no longer reported, so it stays above the access node. Observed with the prototype: `Filter` directly over the scan.
- **UPDATE / DELETE** with such a WHERE: same extraction path. Observed with the prototype; no separate test.
- **Store module.** The change is in shared extraction, and the new tests assert rows only, so they hold under both modules. Not run under the store module during research — the TODO has a focused run.

# Tests

Three additions; each fails on current source with the planner error above unless marked control.

**1. `packages/quereus/test/logic/15.1.4.1-datetime-comparison-normalization-index.sqllogic`** — the ticket's reproduction. 15.1.4 itself cannot use `create index` (the capability directive is whole-file), so the indexed twin goes in its index companion, as a new section numbered to match 15.1.4's section 4. Append:

```
-- ============================================================
-- 4. The other comparison sites
-- ============================================================

-- The indexed twin of 15.1.4's `sm`. A list member that is another column of the same
-- table cannot be an index lookup key (the key is computed before any row is read), so
-- the IN is checked per row and answers as the unindexed table does, NULL member included.
create table smi (k integer primary key, x text null, t datetime null);
-- run
create index smi_x on smi (x);
-- run
insert into smi values (1, 'junk', '2020-01-01T00:00:00Z'), (2, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z'), (3, 'junk', null), (4, 'other', null);
-- run
select k from smi where x in (t, 'junk') order by k;
→ [{"k":1},{"k":3}]
```

**2. `packages/quereus/test/logic/07.9-in-value-list.sqllogic`** — one statement per further route in the table above. This file reaches seeks through inline `primary key` / `unique` columns, so it needs no index DDL. Add before the BLOB section:

```
-- ===== A list member that is a column of the same table is checked per row =====
-- Such a member is unknown until the row is read, so it cannot be a seek key
-- (bug-in-list-naming-sought-tables-column-fails-to-plan). Each statement reached
-- the seek by a different route and failed to plan.

create table t4 (k integer primary key, v integer null unique, w integer null);
insert into t4 values (1, 1, 5), (2, 7, 7), (3, 9, null), (4, null, 4);

-- single member naming the tested column itself (was an equality seek on the key)
select k from t4 where k in (k) order by k;
→ [{"k":1},{"k":2},{"k":3},{"k":4}]

-- member inside a converting cast
select k from t4 where v in (cast(w as real), 1) order by k;
→ [{"k":1},{"k":2}]

-- the list merged with an OR-ed equality
select k from t4 where v in (w, 1) or v = 9 order by k;
→ [{"k":1},{"k":2},{"k":3}]

drop table t4;

create table t5 (a integer, b integer, w integer null, primary key (a, b));
insert into t5 values (1, 1, 1), (1, 2, 9), (1, 3, 4), (2, 1, 1), (2, 2, 9);

-- composite key: the pinned leading column still seeks, the list is checked per row
select a, b from t5 where a = 1 and b in (w, 2) order by a, b;
→ [{"a":1,"b":1},{"a":1,"b":2}]

-- OR of whole keys, one component a single-member list naming a sibling column
select a, b from t5 where (a = 1 and b in (w)) or (a = 2 and b = 2) order by a, b;
→ [{"a":1,"b":1},{"a":2,"b":2}]

drop table t5;
```

All expected rows were produced by the prototype run.

**3. `packages/quereus/test/plan/or-collapsed-in-value-exprs.spec.ts`** — control, passes before and after. Under `describe('controls that were already correct')`, using the file's `col` helper (which asserts the plan contains an `IndexSeekNode` and returns the single output column sorted):

```ts
it("IN member read from an enclosing query's row still seeks", async () => {
	expect(await col('select (select count(*) from p b where b.i in (a.i, 30)) as n from p a'))
		.to.deep.equal([1, 2, 2]);
});
```

It pins the one thing the fix could over-reach on: declining a list because it has a column reference at all, rather than a reference to the constrained table. The outer `p a` is a scan, so the only seek in that plan is the inner one (observed: seek present, rows `2, 2, 1`).

No new test for `classifyValueBinding`: its behaviour does not change, and the existing comparison / BETWEEN suites cover it.

# Docs

- **`docs/invariants.md` § OPT-061.** The file measures 11,993 words against a hard 12,000 cap (`yarn docs:check`; see blocked ticket `invariant-register-outgrows-word-cap`), and an entry's prose is capped at 120 words, so this edit must shrink the entry. Add one line after the existing `code:` line for `collapseBranchesToIn`: ``- code: `packages/quereus/src/planner/analysis/constraint-extractor.ts` — `valueReadsConstrainedRow` `` (5 words). Replace the prose paragraph (114 words) with this (102 words; net −7 for the file). It also corrects the stale last sentence, which says a violation fails at run time as "No row context found" — it now fails planning with the named error:

  > A seek key for table T is evaluated before any row of T is read. It may reference columns of *other* relations — an ordinary correlated seek — but never a column of T itself. Constraint extraction upholds this: every `PredicateConstraint.valueExpr` entry evaluates to that member's **value**, never the branch's source comparison, and a comparison, `BETWEEN` or `IN` whose value reads T's own row yields no constraint and stays a residual filter (`valueReadsConstrainedRow`). `IndexSeekNode`'s constructor re-checks every key, so the access-path rule, the monotonic-range clone and `withChildren` key substitution are covered by construction; a violation fails planning with a named internal error.

  Keep the existing `guard:` and `doc:` lines (exactly one `guard:` is allowed).
- **`docs/optimizer-rule-families.md` § Predicate Analysis and Pushdown.** Under the *Constraint Extraction* bullet, next to the *Wrapper rule* sub-bullet, add an *Own-row rule* sub-bullet: a comparison, `BETWEEN` bound or `IN` member that reads a column of the constrained table itself (at any depth, through casts) yields no constraint; one predicate (`valueReadsConstrainedRow`) is called from both the comparison/BETWEEN path and the IN path; an `IN` with one such member stays residual whole because an IN is a disjunction; references to *other* relations remain seekable (correlated pushdown). Link to Invariants § OPT-061.
- **`docs/optimizer.md`** has no statement of this rule and needs none; its *Current limitations* list is about missed optimizations, and this is a correctness rule owned by the two places above.

# Related board tickets (site-claim check)

Nothing in `fix/`, `plan/`, `implement/` or `review/` names `constraint-extractor.ts` besides this ticket. Backlog tickets that do, none overlapping these lines: `debt-or-in-collapse-drops-correlated-flag` (Decision 6), `bug-ordered-query-duplicates-collapsed-or-residual` (duplicate residual from OR collapses), `debt-oversized-source-files` (this adds about ten lines to a listed file), `debt-relation-key-branded-type`, `debt-planner-analysis-readme-stale`, `feat-index-nested-loop-offer-filter-predicates`, `known/4-is-bool-predicate-constraint-pushdown`, `known/4-or-to-union-rewriting`.

## TODO

- Add `valueReadsConstrainedRow` beside `bindingReferencesOuterTable` in `constraint-extractor.ts`.
- Call it from `classifyValueBinding` (replacing the inline own-column test) and from `extractInConstraint` (after the `allUsable` check, gated on `!allLiteral`).
- Bring the four comments listed under *Design* in line.
- Add the section-4 block to `15.1.4.1-datetime-comparison-normalization-index.sqllogic`.
- Add the `t4` / `t5` block to `07.9-in-value-list.sqllogic`.
- Add the control to `test/plan/or-collapsed-in-value-exprs.spec.ts`.
- Update `docs/invariants.md` § OPT-061 and `docs/optimizer-rule-families.md` as specified; confirm with `yarn docs:check` that the register is still under its cap.
- Focused run first: `yarn workspace @quereus/quereus test --grep "07.9-in-value-list|15.1.4|OR-collapsed IN"`, then the same two logic files under the store module: `yarn workspace @quereus/quereus test:store --grep "07.9-in-value-list|15.1.4"`.
- Then `yarn build`, `yarn lint`, `yarn test`, `yarn docs:check`.
