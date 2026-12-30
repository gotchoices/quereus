---
description: A `case` or an earlier `where` condition now keeps protecting a conversion when the same conversion is written twice in the query. Before, the query failed on a row that the condition was written to keep away from it.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/planner/rules/cache/rule-scalar-cse.ts
  - packages/quereus/src/planner/rules/predicate/rule-filter-merge.ts
  - packages/quereus/src/planner/rules/predicate/rule-filter-conjunct-ordering.ts   # the NOTE only
  - docs/optimizer-rules.md
  - docs/optimizer-costing.md
  - packages/quereus/test/logic/86-scalar-cse.sqllogic
  - packages/quereus/test/optimizer/scalar-cse.spec.ts
---

# What was done

`rule-scalar-cse` computes an expression that a query repeats only once. It used to do so below the filter and for every branch of a `case`, so `integer(v)` ran for rows the query keeps away from it. It now walks the chain of project, sort and filter from the bottom up, and shares an expression below an operator only if that operator evaluates it for every row it reads. It does not share where predicate pushdown would then run a condition ahead of the one that guards it.

The documentation now says that `where` promises no evaluation order and that `case` is the way to guard a conversion.

The review added one fix: a filter inside a derived table now runs before the filter around it.

## Review findings

**Checked**

- The rule against the emitters of `case`, `and` / `or`, `in`, filter, sort and project, and against the compiled form of `case` in `scalar-fusion.ts`: the list of operands that always run is right.
- `withChildren` of project, filter and sort: attribute ids and sort directions survive the rebuild.
- That a comparison of a column with a constant cannot raise an error: casts and comparison conversions are lenient.
- 20 guard queries, with the rule on and off, and with condition reordering on and off. In no query did the rule cause a failure. The remaining failures have other causes: the two below, condition reordering (documented), and conditions split between the sides of a join.
- The new tests: kept, none cut. Each pins a different guard position.

**Found and fixed here**

- `rule-filter-merge` put the outer filter's condition ahead of the inner one, so `select length(v) from (select * from items where length(v) < 3) q where integer(v) > 10` failed. The original ticket listed derived tables as not covered; the cause was this order, and the inner condition now goes first. `rule-filter-conjunct-ordering` can still reorder the merged conditions, as documented.
- With that order, the check for pushdown in `rule-scalar-cse` had to look at the conditions of all filters of the chain together, not at each filter alone. Two queries added to `86-scalar-cse.sqllogic`; each half of the fix was seen to be needed.
- The golden plan `basic/multi-filter-keyed` was regenerated. The two conditions swap places; nothing else changes.
- A comment in `optimizer.ts` still said that predicates are pure and their order does not matter. Corrected, and the `ruleFilterMerge` and `ruleScalarCSE` entries in the docs updated.

**Filed**

- `backlog/bug-a-case-does-not-protect-a-subquery-in-its-branch`: the case the implementer had not traced. It is real: the rules that turn a subquery into a join compute it for rows whose `case` takes another branch. `docs/optimizer-costing.md` names the gap.

**Tripwires**

- None added. The implementer's two `NOTE:` comments in `rule-scalar-cse.ts` (`and` / `or` without a subquery; `is null` and `in` counted as able to fail) cost only time and stay. The hand-written list of operators that skip an operand is taken up by the filed ticket, which asks for one shared definition.

**Validation**

- `packages/quereus`: all 476 spec files run in parallel shards, `performance-sentinels` on its own. The one failure was the golden plan above; it passes after regeneration. eslint and the test type check pass.
- All other packages' tests pass against a fresh `tsc -b` build.
- Not run: `yarn test:store`, and the app bundles.
