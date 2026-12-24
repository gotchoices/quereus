---
description: Looking up rows of a view by a column of the row a query is currently on used to read every row of the view's tables when the view joins two tables. The lookup now reads only the matching rows, as it already did for a fixed value.
architecture: docs/optimizer-rule-families.md#predicate-analysis-and-pushdown
files:
  - packages/quereus/src/planner/rules/predicate/rule-join-predicate-pushdown.ts   # `attributeSide`, its call, and the file header
  - packages/quereus/test/optimizer/rule-join-predicate-pushdown.spec.ts   # four new tests
  - docs/optimizer-rules.md   # `ruleJoinPredicatePushdown` entry
  - docs/optimizer-rule-families.md   # new "Split across a Join" bullet
  - packages/quereus/src/planner/rules/predicate/rule-predicate-pushdown.ts   # `canPushBelowProject`, the equivalent already shipped for a projection; not changed
difficulty: easy
repro: verified
---

# What changed

`rule-join-predicate-pushdown` moves a `where` conjunct onto one side of a join. It used to refuse any conjunct reading an attribute id that neither side outputs, which includes a column of an enclosing query's row (`o.id` in `x.id = o.id`). It now sorts each id into one of three kinds:

- output by one branch: counts for that side, and a conjunct reading both sides stays above;
- defined in the join's subtree but output by neither branch (an `exists … as` flag): the conjunct stays above;
- defined nowhere in the join's subtree: an outer column, ignored. It resolves from the enclosing row's runtime context, which is installed before the join opens.

A conjunct containing a sub-query keeps its old treatment: any id in neither side's set declines it, because the sub-query's own ids are also defined nowhere in the join. A conjunct reading only outer columns stays above. Which sides may receive a conjunct, the side-effect refusal and the termination argument are unchanged.

The header's old `NOTE:` proposed switching to the `correlated` set of `predicate-dependencies.ts`. That set does not hold the outer ids of a plain conjunct, so the NOTE was wrong and is removed.

# Tests added (`rule-join-predicate-pushdown.spec.ts`)

- Correlated equality over an inner join, over a left join (preserved side) and over a lateral cross join (three tests, one shared helper): an index seek on `entry`, no filter above the join, and correct rows across three outer rows, one of which has no match.
- `hasT or e.id = 5`, an existence flag beside a left column: stays above the join and returns the right rows. This is the one new refusal branch.

# Validation

- All `packages/quereus` spec files, run as parallel shards: 11,459 passing, 23 pending, 0 failing. No existing assertion was edited; one existing test comment was reworded.
- eslint and `tsc -p tsconfig.test.json --noEmit`: clean. These are the two halves of the only real lint in `yarn lint`.
- Not run: `yarn test:store`, and the other packages' test suites.

# Known gaps

- The fix stage compared 46 query shapes before and after with a prototype of the same logic (identical rows, none reading materially more). That comparison was not repeated on the final code, and only the shapes listed above have permanent tests.
- A correlated conjunct landing on the *right* branch has no dedicated test, nor does a range or `or` conjunct.
- SiteCAD's `EffectiveParameter` view was only checked by the fix stage as a reconstruction. There `Solid`, `Instance` and `Component` now seek for a correlated `entity_id`, but `EntityProp` (2,000 rows) is still read whole once per outer row because the planner picks a hash join. It does the same for a literal `entity_id`, so the two now behave alike in the reconstruction. SiteCAD reports that its literal lookup seeks every table, so the real view should too, but neither the real view nor Lamina was checked.
