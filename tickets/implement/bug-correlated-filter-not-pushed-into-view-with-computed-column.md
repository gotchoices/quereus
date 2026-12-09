description: When a query looks up rows of a view by a column of the row it is currently on, the lookup is not pushed into the view if the view calculates any of its columns — so the view's whole table is read instead of one key being looked up. The same lookup against a fixed value is pushed in and reads one row.
architecture: docs/optimizer-rule-families.md#predicate-analysis-and-pushdown
files:
  - packages/quereus/src/planner/rules/predicate/rule-predicate-pushdown.ts   # `readsOnlyProjectInput` / `pushAcrossProject` — the one site to change
  - packages/quereus/src/planner/analysis/equi-correlation.ts   # `collectDefinedAttrIds` — the helper the fix uses
  - packages/quereus/src/planner/analysis/predicate-dependencies.ts   # `collectPredicateAttributeIds` — what the gate reads today
  - packages/quereus/test/optimizer/predicate-pushdown.spec.ts   # the two existing guards that pin the boundary this fix must not cross
  - packages/quereus/test/plan/predicate-pushdown.spec.ts   # home for the new plan test (see the "pushes PK predicate through view into INDEXSEEK" case)
  - docs/optimizer-rule-families.md   # ~l.157: the Project gate's documented refusal, with the NOTE this ticket resolves
repro: verified
----

# What happens

`rule-predicate-pushdown` moves a `Filter` below a `Project` one conjunct at a time. A conjunct may move only if `readsOnlyProjectInput` finds every attribute id it reads among the Project's *input* attributes. The rule is "must exist below", so an attribute id belonging to an enclosing query's row — a correlated reference — fails it, and the whole conjunct stays above the Project.

A view that computes a column keeps its `Project` in the plan. A view that computes nothing has its identity projection elided, which is why the no-computed-column view seeks under the same query and the computing one does not. The same comparison against a literal or a bound parameter has no attribute id outside the Project's input, passes the gate, is pushed below the Project, and reaches the table access as an index seek.

The site already names the fix. `readsOnlyProjectInput` carries:

```
// NOTE: this refuses one case it could allow — a correlation onto a GRANDPARENT scope's
// attribute, which the Project neither produces nor consumes, so the push would be safe.
// ... Buying it back means distinguishing "outer-scope id" from "id this Project defines",
// e.g. by testing membership in the Project's own output attributes first.
```

This ticket buys that case back. It is a tripwire note, not an accepted tradeoff — no decline was recorded at the site, and the measurement below is the cost it was waiting on.

## Measured

Fixture: `Fence` (3 rows), `FenceSection` (N rows, `fence_id` alternating 1 and 2 so fence 3 has none), `create index FenceSection_fence on FenceSection (fence_id)`, `create view FenceSectionStatus as select id, fence_id, name, id * 2 as twice from FenceSection`, both tables `using memory`.

```sql
select s.id, ((select 1 from FenceSectionStatus x where x.fence_id = s.id limit 1) is null) as t
from Fence s where s.id = 3
```

Inner rows handed to the engine for one execution, counted with `select operation, count(*) from row_trace(?) group by operation`:

| | today | with the fix |
| --- | --- | --- |
| fence with no sections, N=500 | 500 (`IndexScan(FenceSection)`) | 0 |
| fence with sections | 1 (the scan stops at the first match, under `limit 1`) | 1 (`IndexSeek(FenceSection)`) |

In a read of several outer rows it is one full scan per outer row. The plan goes from `Filter[x.fence_id = s.id] > Project[id, fence_id, name, id*2 as twice] > INDEX SCAN FenceSection` to `Project[…] > INDEX SEEK FenceSection USING FenceSection_fence`, with no residual Filter.

A view carrying a left join and a correlated subquery among its columns behaved the same way as the computing one in the original report (400 / 4,000 / 40,000 inner rows at 200 / 2,000 / 20,000, 2.3 s at 20,000); the shape is the same surviving `Project`, so it is covered by the same change. A derived table written in place of the view is also covered — the plan shape is identical.

# The change

In `pushAcrossProject`, classify an attribute id into three kinds instead of two:

- **in the Project's input** — safe, as today.
- **defined anywhere in the Project's subtree** (its own output attributes, which is where a computed or re-aliased column's fresh id lives, or an attribute of a node further down that the Project does not expose) — refuse, as today. This is the case the gate exists for: pushing below the node that mints the id strands the reference at runtime with "No row context found for column …".
- **defined nowhere in the Project's subtree** — a genuine outer-scope correlated reference. Allow it. The Project is not a correlation boundary: correlated references resolve by attribute id off the live runtime context stack, and moving the Filter from just above the Project to just below it does not change which outer row context is installed. So the reference resolves identically either side.

`collectDefinedAttrIds(project)` from `planner/analysis/equi-correlation.ts` answers the second and third cases in one walk. Compute it lazily — only a conjunct with an id outside the Project's input needs it, which is the uncommon path.

**What this does not change.** The gate was widened to span subquery operands by `bug-correlated-subquery-cannot-read-outer-computed-column`, because a scalar-only dependency walk let a correlated reference inside an `exists (…)` slip below the Project that computed the column it read. That refusal is preserved exactly: the computed column's id *is* one of the Project's own output attributes, so `collectDefinedAttrIds` still finds it and the conjunct still stays above. The two existing guards in `test/optimizer/predicate-pushdown.spec.ts` pin both sides of that boundary already — "keeps the FILTER above the Project when a sub-query correlates to a computed column" and "still pushes the FILTER below the Project when the correlation is on a pass-through column" — and both pass unchanged under the prototype. This ticket adds the third kind, which neither of them covers.

Prototyped and measured as above; `yarn workspace @quereus/quereus run test` passed whole (11,308 passing, 0 failing) with the change in place, golden plans and `test/logic/07.7.8-correlated-ref-to-computed-column.sqllogic` included.

# Scope notes

- Leave the second `NOTE:` at the site alone — a column the Project *repeats* (`select id as x, id as y`) gets a fresh id at its second position and is still refused. That id is in the Project's own output, so it lands in the "refuse" kind, correctly and for the stated reason.
- `rule-aggregate-predicate-pushdown` refuses any conjunct with a non-empty correlated set outright, for a different and still-valid reason (`remapColumnRefs` skips relational children, so a carried-down correlated reference would keep pointing at the aggregate's output id). Do not generalize this fix to that rule.

# TODO

- In `pushAcrossProject` / `readsOnlyProjectInput` (`packages/quereus/src/planner/rules/predicate/rule-predicate-pushdown.ts`), add the outer-scope arm: an id neither in the Project's input nor in `collectDefinedAttrIds(project)` no longer refuses the conjunct. Compute the defined-id set lazily.
- Replace the first `NOTE:` at that site with a statement of the three-way classification and why the outer-scope kind is safe (the Project is not a correlation boundary). Keep the second `NOTE:` as it stands.
- Add one plan test to `packages/quereus/test/plan/predicate-pushdown.spec.ts`, beside "pushes PK predicate through view into INDEXSEEK": a correlated equality on a plain column of a view that also computes a column, asserting `INDEXSEEK` on the base table, no `INDEXSCAN` of it, and no residual `FILTER` below the view's Project. Assert the result rows too.
- Update `docs/optimizer-rule-families.md` (~l.157): the paragraph currently says the Project gate is "pessimistic in one documented direction"; restate it as the three-way classification and drop the claim for the outer-scope case.
- Run `yarn workspace @quereus/quereus run test` and `yarn lint`.
