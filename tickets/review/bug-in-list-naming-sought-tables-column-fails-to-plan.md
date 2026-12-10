description: Fixed a crash where a query listing another column of the same table inside an IN list, such as "where x in (t, 'junk')", failed with an internal planner error instead of returning rows; the list is now checked row by row.
architecture: docs/invariants.md#opt-061--a-seek-key-never-references-a-column-of-the-table-being-sought
files:
  - packages/quereus/src/planner/analysis/constraint-extractor.ts        # the whole fix: new `valueReadsConstrainedRow`, called from `classifyValueBinding` and `extractInConstraint`
  - packages/quereus/test/logic/15.1.4.1-datetime-comparison-normalization-index.sqllogic   # new section 4 — the reproduction
  - packages/quereus/test/logic/07.9-in-value-list.sqllogic              # new `t4` / `t5` block — the other routes to the same failure
  - packages/quereus/test/plan/or-collapsed-in-value-exprs.spec.ts       # one control
  - docs/invariants.md                                                   # OPT-061 prose replaced, one `code:` pointer added
  - docs/optimizer-rule-families.md                                      # § Predicate Analysis and Pushdown — new *Own-row rule* sub-bullet
repro: verified
----

# What changed

An IN list could be accepted as an index constraint even when one of its members was a column of the very table being filtered. Such a value is not known until a row of that table is read, so it can never be an index lookup key, and the plan check in `IndexSeekNode`'s constructor correctly refused the plan — the query failed with an internal planner error instead of running. The comparison and `BETWEEN` spellings never had the defect, because both route their value side through `classifyValueBinding`, which refused an own-row value; the IN path did not call it.

Three edits in `packages/quereus/src/planner/analysis/constraint-extractor.ts`, exactly as the implement ticket specified:

- **`valueReadsConstrainedRow`** (new, beside its mirror `bindingReferencesOuterTable`, ~l.362): true when any column reference anywhere in a value expression, at any depth and through casts, is an attribute of the constrained table. It reuses the already-imported `collectColumnRefAttributeIds`.
- **`classifyValueBinding`** now calls it (one early return after the literal case) instead of testing the cast-unwrapped top node inline. No behaviour change for comparison / `BETWEEN`: the old inline test was equivalent for everything `isDynamicValue` admits today, and the walk stays right if `isDynamicValue` is ever widened.
- **`extractInConstraint`** declines the whole list when any member reads the constrained row (gated on `!allLiteral`, so all-literal lists skip the walk). The IN conjunct then lands on the extractor's residual list and is checked per row. Declining the *whole* list is deliberate — an IN is a disjunction, so seeking the other members would drop rows that match only the own-row member.

Four comments in that file were brought in line (the `valueExpr` doc on `PredicateConstraint`, `classifyValueBinding`'s doc, `isDynamicValue`'s doc, and the stale `// IN list -> IN constraint (literals only)`). `assertSeekKeysRowIndependent` in `table-access-nodes.ts` was **not** touched: it stays the backstop, as the ticket's Decision 5 settled. The OR collapses (`collapseBranchesToIn`, `tupleComponentOf`, `branchToRangeSpec`) were not touched either — they only copy value expressions from constraints the two patched paths produce, so they inherit the rule.

# Use cases to exercise

The reproduction, which now returns rows instead of failing to plan:

```sql
create table sm (k integer primary key, x text null, t datetime null);
create index ix on sm (x);
insert into sm values (1, 'junk', '2020-01-01T00:00:00Z'), (2, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z');
select k from sm where x in (t, 'junk');   -- [{"k":1}]
```

Each of these reached the same failure through a different part of the access-path rule and now plans:

- `x in (t, 'junk')`, `x in (k, 'junk')`, `x in (cast(t as text), 'junk')`, `x in (?, t)` on a single-column index — multi-value IN seek
- `k in (k)` on the primary key, `v in (v)` on a `unique` column — single-member IN read as an equality
- `v in (w, 1) or v = 9` — the OR merged into one IN that copies the members
- `a = 1 and b in (w, 2)` on `primary key (a, b)` — composite seek; the leading column still seeks, the list becomes a filter above
- `(a = 1 and b in (w)) or (a = 2 and b = 2)` on `primary key (a, b)` — key-list seek from the single-member IN
- `update … where x in (t, 'junk')` and `delete … where x in (t, 'junk')`
- `select (select count(*) from p b where b.i in (a.i, b.id)) from p a` — inside a correlated subquery

What must **not** regress: a member read from an *enclosing* query's row is a different table instance with different attribute ids, so it is still seekable — `select (select count(*) from p b where b.i in (a.i, 30)) from p a` must still plan an index seek on the inner query. That is the one thing this fix could over-reach on, and it is the spec control below.

Semantics worth checking by hand: `x in (t, 'junk')` with `t` NULL is true when `x = 'junk'` and NULL otherwise (row excluded) — rows 3 and 4 of the new section 4 pin that.

# Tests added

| Test | What it verifies |
| --- | --- |
| `test/logic/15.1.4.1-datetime-comparison-normalization-index.sqllogic` § 4 (`smi`) | The ticket's reproduction: a list member naming a sibling column of an indexed table answers as the unindexed table does, NULL member included. (15.1.4 itself cannot `create index` — the capability directive is whole-file — so the indexed twin lives in the index companion.) |
| `test/logic/07.9-in-value-list.sqllogic`, new `t4` / `t5` block | One statement per further route to the same failure: the member being the tested column itself, a member inside a converting cast, the OR-merged list, the composite-key seek keeping its leading-column seek, and the OR-of-whole-keys with a single-member list. |
| `test/plan/or-collapsed-in-value-exprs.spec.ts` — "IN member read from an enclosing query's row still seeks" | **Control** (passes before and after): a correlated member is not an own-row value and still plans an `IndexSeek`. |

No test for `classifyValueBinding`: its behaviour does not change, and the existing comparison / `BETWEEN` suites cover it.

**Verified the new tests actually bite.** With the one-line IN decline temporarily replaced by a comment, the two logic files fail with the internal planner error; with it restored they pass. The restore was checked in the same command.

# Validation run

- `yarn workspace @quereus/quereus test --grep "07.9-in-value-list|15.1.4|OR-collapsed IN"` — 19 passing; all three target files ran.
- `yarn workspace @quereus/quereus test:store --grep "07.9-in-value-list|15.1.4"` — 3 passing (LevelDB store module).
- `yarn build` — clean. `yarn lint` — clean. `yarn test` — whole monorepo, exit 0.
- `yarn docs:check` — passes; `docs/invariants.md` went 11993 → 11986 words against the 12000 cap, so the OPT-061 edit shrank the register as required.

# Known gaps and things a reviewer should look at

- **Decision 2 (`classifyValueBinding` using the shared helper) was never prototyped.** It is argued equivalent by reading: the old inline test looked at the cast-unwrapped top node, and `isDynamicValue` admits only a parameter or a column reference under casts, so the only shapes that reach it have their column reference at that top node. The existing comparison / `BETWEEN` suites passing in the full run is the evidence that nothing changed there, not a targeted test. Worth a second read.
- **A second consumer reads the same constraints and was not separately tested.** `computeCoveredKeysForConstraints` counts a single-member IN as pinning a key column unless the constraint is marked `correlated`, and an own-row member was never so marked — so `k in (k)` on a primary key would have been taken as "at most one row". The fix removes the constraint entirely, which removes that reading too, but in-tree every key column has an index and the planner error fired first, so there is no before/after observation of the key-coverage path on its own. `FilterNode.computePhysical` and `change-scope.ts` are its readers.
- **Wider "constrained table" callers.** `FilterNode.computePhysical` builds its `TableInfo` from the filter's source, which may be a join output; a member from either joined side then reads the constrained relation's row and the IN yields no constraint — which is what `=` already did in that context. By inspection only.
- **`debt-or-in-collapse-drops-correlated-flag`** (backlog) is a neighbouring but distinct defect in the same file: the merged IN loses its mark for references to an *outer* row. Deliberately left alone (the implement ticket's Decision 6).
- The expected rows in the new logic tests came from the research prototype and are now reproduced by the real fix; they were not independently derived from the unindexed table a second time, except for the section-4 case, which matches 15.1.4's existing unindexed `sm` answer.
