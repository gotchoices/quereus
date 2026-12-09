description: A query that looks up rows of a view by a column of the row it is currently on now reads one key from the underlying table instead of the view's whole table, even when the view calculates one of its columns. It already behaved that way for a lookup against a fixed value.
architecture: docs/optimizer-rule-families.md#predicate-analysis-and-pushdown
files:
  - packages/quereus/src/planner/rules/predicate/rule-predicate-pushdown.ts   # the change: `pushAcrossProject` + the new `canPushBelowProject`
  - packages/quereus/test/plan/predicate-pushdown.spec.ts   # the new plan test ("pushes a correlated predicate through a view that also computes a column")
  - packages/quereus/test/optimizer/predicate-pushdown.spec.ts   # the two existing guards on the refusal side — unchanged, still passing
  - docs/optimizer-rule-families.md   # l.157 bullet restated as the three-way classification
repro: verified
----

# What changed

`rule-predicate-pushdown` moves a `Filter` below a `Project` one conjunct at a time. The gate used to be two-valued — every attribute id the conjunct needs must exist in the Project's *input*, or the conjunct stays above — so a correlated reference onto an enclosing query's row (an id the Project neither produces nor consumes) failed it and held the conjunct above the Project. A view that computes a column keeps its `Project` in the plan, so such a lookup scanned the view; a view that computes nothing has its identity projection elided and seeked.

`readsOnlyProjectInput` is replaced by `canPushBelowProject`, which sorts each id into three kinds:

- **in the Project's input** — safe, as before (attribute ids survive the move).
- **defined somewhere in the Project's subtree but not in its input** — refuse, as before. This is the computed/re-aliased column's own output id, or an attribute of a deeper node the Project does not expose; pushing below the node that mints the id strands the reference at runtime with "No row context found for column …".
- **defined nowhere in the Project's subtree** — a genuine outer-scope correlated reference. Now allowed. A `Project` is not a correlation boundary: the reference resolves by attribute id off the live runtime context stack, and moving the `Filter` from just above the `Project` to just below it does not change which outer row context is installed.

`collectDefinedAttrIds(project)` (from `planner/analysis/equi-correlation.ts`) answers the second and third kinds in one walk, computed lazily behind a closure — only a conjunct carrying an id from outside the Project's input pays for it, which is the uncommon path.

Also updated: the first `NOTE:` at the site, replaced by the three-way classification and the reason the outer-scope kind is safe (the second `NOTE:`, about a column the Project *repeats*, is unchanged and still accurate — that id is in the Project's own output, so it lands in the refuse kind); the file-header "Across Project" bullet, which said "(or an outer id)"; the `pushAcrossProject` docstring; and the `docs/optimizer-rule-families.md` l.157 bullet, whose "pessimistic in one documented direction" claim for this gate is retired (the aggregate rule's blanket refusal, and the repeated-column case, are still named as the remaining pessimism).

# Validation

**Plan shape, before and after** (measured by temporarily restoring the old two-valued gate in place, then restoring the fix):

```sql
create table a (id integer primary key, x integer, name text) using memory;
create table o (oid integer primary key) using memory;
create view vb as select id, x, name, x * 2 as twice from a;
select o.oid, (select v.name from vb v where v.id = o.oid) as n from o
```

| | spine under the sub-select's Alias |
| --- | --- |
| before | `FILTER[v.id = o.oid]` > `PROJECT[id, x, name, x*2 as twice]` > `INDEX SCAN a` |
| after | `PROJECT[…]` > `INDEX SEEK a USING primary` (no residual `FILTER`) |

Rows identical either way (`{2,'mid'},{3,'hi'},{9,null}` — the unmatched outer row still yields NULL).

**Test added** — one, in `packages/quereus/test/plan/predicate-pushdown.spec.ts` beside the "pushes PK predicate through view into INDEXSEEK" case:

- *"pushes a correlated predicate through a view that also computes a column"* — pins the third kind: asserts `INDEXSEEK` and no `INDEXSCAN` among the access nodes for the base table, no `FILTER` anywhere in the plan, and the three result rows. Confirmed to fail on the old gate (it produced `FILTER` + `INDEXSCAN`) and pass on the new one.

No other test added. The refusal side already has row coverage (`test/logic/07.7.8-correlated-ref-to-computed-column.sqllogic`) and both plan-shape guards (`test/optimizer/predicate-pushdown.spec.ts`: "keeps the FILTER above the Project when a sub-query correlates to a computed column" and "still pushes the FILTER below the Project when the correlation is on a pass-through column"), and all three pass unchanged — they are the boundary this change must not cross, so a reviewer should treat them as the primary evidence that it did not.

**Suites run:** `yarn workspace @quereus/quereus run test` — 11309 passing, 23 pending, 0 failing (11308 before, +1 for the new test); golden plans included. `yarn lint` — clean. `yarn test:store` not run (slower LevelDB path; this change is planner-only and storage-module independent).

# Worth a reviewer's attention

- **The third kind's safety argument is the whole change.** It rests on "a `Project` is not a correlation boundary" — correlated references resolve by attribute id off the runtime context stack, not by position relative to the `Project`. The suite agrees (nothing regressed, including the correlated-subquery and decorrelation suites), but this is an argument about the runtime's context discipline, not something a test proves exhaustively. If there is a node that *does* install or rewrite a row context between a `Project` and its source, this gate would be reasoning about the wrong boundary — I did not find one, and `pushAcrossProject` only ever inserts the Filter directly between the `Project` and `project.source`, so there is nothing between them to install anything.
- **`collectDefinedAttrIds` walks `getChildren()`, so it descends into scalar children too** — including a projection's own sub-query operand. That makes the "defined below" set a superset of the relational-only subtree's, which errs toward *refusing* (the safe direction), so it cannot wrongly admit a conjunct. Worth confirming that reading.
- **Cost:** one extra subtree walk per `Project` per rule firing, and only when a conjunct carries an id from outside the Project's input. Not measured as a planner-time delta; the full suite's wall-clock is unchanged within noise (5m either side). `collectPredicateAttributeIds` already carries its own unmeasured-cost `NOTE:` in `analysis/predicate-dependencies.ts`, which this does not make worse.
- **`rule-aggregate-predicate-pushdown` was deliberately left alone** — it refuses any conjunct with a non-empty correlated set, for a different and still-valid reason (`remapColumnRefs` skips relational children, so a carried-down correlated reference would keep pointing at the aggregate's output id). The ticket said not to generalize the fix there; I did not.
