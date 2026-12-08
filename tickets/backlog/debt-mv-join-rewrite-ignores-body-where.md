description: The optimizer can answer a join query from a materialized view over the same join, but the check that allows this assumes such views never have a WHERE clause, which stopped being true when filtered join views became maintainable. Today a different, undocumented check happens to block the unsafe case; the rewrite should compare the view's filter explicitly so a later change cannot start returning rows from a filtered view to a query that asked for all of them.
architecture: docs/mv-query-rewrite.md#join-subsumption
files: packages/quereus/src/planner/analysis/query-rewrite-matcher.ts (`matchJoinFragmentToMv`, its arm doc block above `JoinFragmentShape`, the "Residual: the MV body has no WHERE" comment), packages/quereus/src/planner/rules/cache/rule-materialized-view-rewrite.ts, docs/optimizer-rule-families.md (join-subsumption paragraph: "A join MV body carries **no WHERE**"), packages/quereus/test/query-rewrite-join.spec.ts
repro: static
severity: wrong-result
likelihood: unusual
tradeoffs: Nothing returns wrong rows today (a probe on 2026-12-07 showed the rewrite declining both a `T`-only and a `P`-referencing WHERE), so this is hardening against a future optimizer change, not a live fix.
----

# Join query rewrite assumes a join view has no WHERE

## What is wrong

The read-side rewrite (`ruleMaterializedViewRewrite`, join arm `matchJoinFragmentToMv`) answers a query `select … from T join P on …` from a materialized view whose body is the same 1:1 join. Its soundness argument (doc block above `JoinFragmentShape`, and the comment at the "Residual" step) says: "a join MV body carries **no WHERE** (the row-time `'join-residual'` create gate rejects a partial join body), so predicate entailment is trivial — every fragment WHERE conjunct is residual." `docs/optimizer-rule-families.md` repeats it.

That has been false since the join-residual arm accepted a body WHERE (partial-WHERE widening), and `mv-maintains-join-that-drops-unmatched-rows` kept it so. `matchJoinFragmentToMv` never reads the view body's WHERE: it compares tables, join type, equi-pairs and projected columns, then treats the whole query WHERE as the residual. If it ever accepted a view `select t.id, p.name from t join p on t.fk = p.id where t.amt > 5` for the query `select t.id, p.name from t join p on t.fk = p.id`, it would return only the `amt > 5` rows.

## Why it does not happen today

Probe (memory tables, `p(id pk, name, score)`, `t(id pk, fk not null references p, amt)`): with an unfiltered view the query plan is `INDEX SCAN mv`; with `where p.score > 5` or `where t.amt > 5` on the view the query runs as a hash join over `t` and `p` and returns all rows. Which check declines it was not pinned down. `proveOneToOneJoin` walks through `Filter` nodes by design (a filter narrows the governed rows rather than breaking the 1:1 proof), so it is likely the optimized view body's pushed-down predicate changing the shape `findJoinAssignment` or `equiPairsByBaseCol` sees. Nothing states that this decline is required.

## Expected behavior

The join arm should reject (or entail-check) a view whose body narrows the rows it keeps, as an explicit, documented gate:

- a view body with a WHERE (its own, or one inlined from a view or `FROM` subquery it reads) answers a join query only when the query's WHERE implies the view's, the same entailment the single-table arm does with `recognizeConjunctiveClauses` / `guardClausesEntail`; declining every filtered join view is an acceptable first version;
- the check must not depend on where the optimizer put the predicate (a `Filter`, a pushed-down branch filter, or an index range seek);
- one test in `query-rewrite-join.spec.ts`: a filtered join view must not answer the unfiltered join query (the result equals the base-table join).

Fix the stale doc text in both places when this lands.
