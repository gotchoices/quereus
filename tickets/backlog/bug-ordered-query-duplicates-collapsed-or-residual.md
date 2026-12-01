description: When a query has both an OR condition the planner rewrites into a list (`a = 1 or a = 2`, or an OR of whole multi-column keys) and an ORDER BY that the table's own order already satisfies, the planner checks that condition twice on every row instead of once. The answers are right; the second check is wasted work.
files: packages/quereus/src/planner/rules/retrieve/rule-grow-retrieve.ts (`assembleResidual`, and the Sort arm of `fallbackIndexSupports` that re-probes with `committedResidual`), packages/quereus/src/planner/analysis/constraint-extractor.ts (the OR collapses to `IN` / `TUPLE_IN`, whose `sourceExpression` they set)
repro: verified
severity: cosmetic
likelihood: normal-use
tradeoffs: Only wasted per-row work, never a wrong answer; for a short OR the second evaluation is cheap, so a maintainer may rank it below correctness work.
----

# An absorbed ORDER BY duplicates an OR-collapsed residual

## What happens

Memory module, no index besides the primary key:

```sql
create table t (id integer primary key, a integer, c integer);
select id from t where (a = 1 and c = 1) or (a = 2 and c = 2) order by id;
--   FILTER WHERE (a = 1 and c = 1 or a = 2 and c = 2) and (a = 1 and c = 1 or a = 2 and c = 2)
select id from t where (a = 1 or a = 2) and c > 0 order by id;
--   FILTER WHERE c > 0 and a in (1, 2) and a in (1, 2)
```

The same queries without `order by id` plan one copy (`FILTER WHERE a = 1 and c = 1 or a = 2 and c = 2`). The store module behaves the same way (`... order by a, b` over `primary key (a, b)` with an OR of keys it cannot seek). Note that `c > 0` is not duplicated: only the conjunct that the constraint extractor built by collapsing an OR is.

Seen during the review of `fk-composite-key-batch-seeks` (2026-11-30), with `query_plan(...)` on the built package. The pre-ticket store planner shows the same duplicate, so this predates that ticket. The foreign-key batch statements carry no ORDER BY and are not affected.

## Where it likely goes wrong (static, unconfirmed)

The Sort arm re-probes the module with the committed context and rebuilds the residual through `assembleResidual`. That function takes each unhandled constraint's `sourceExpression`, then adds the committed residual's conjuncts that are not one of those expressions, compared by object identity (`constraintExprs.has(c)`). An OR collapsed into an `IN` or `TUPLE_IN` apparently ends up with a `sourceExpression` that is not the same object as the conjunct in the committed residual, so the identity test misses it and the conjunct is added again. To confirm: log the two nodes' identities in `assembleResidual` for the second query above.

## Expected

Each conjunct of the WHERE appears once in the residual over the access, ORDER BY or not.
