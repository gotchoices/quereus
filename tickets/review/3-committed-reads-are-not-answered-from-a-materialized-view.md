description: A query that asks for the last committed state of a table could be answered from a materialized view, which already holds the open transaction's changes, so it returned uncommitted rows. Such a query now always reads the table itself.
architecture: docs/mv-query-rewrite.md
difficulty: easy
repro: verified
files:
  - packages/quereus/src/planner/analysis/query-rewrite-matcher.ts   # `walkScanFilterChain`, `analyzeJoinQueryFragment`
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION`
  - packages/quereus/test/query-rewrite-equivalence.spec.ts   # last `describe`
  - docs/mv-query-rewrite.md
  - docs/mv-backing-host.md
----

# What was wrong

`committed.t` is a `TableReferenceNode` over the same `TableSchema` as `t`, with `readCommitted` set. The matcher that answers a query from a materialized view compared only the table's qualified name, so it substituted a view whose rows follow the open transaction.

# What changed

- `walkScanFilterChain` returns `undefined` when the leaf reference has `readCommitted`. This covers the projection/filter and aggregate arms, and the DISTINCT arm that `distinct-reaches-materialized-view-substitution` adds if it uses this walk as designed.
- `analyzeJoinQueryFragment` returns the `'shape'` failure when either table reference has `readCommitted`.
- `BUILTIN_SEMANTICS_EDITION` went from 2 (also its value at `v6.5.0`) to 3, with a history line. The example entry in `docs/mv-backing-host.md` shows 3.
- `docs/mv-query-rewrite.md` § Automatic query rewrite says a `committed.` reference is never answered from a view.

# Test

One test, `committed. references › are answered from the table, without the open transaction's rows`. Inside an open transaction with one uncommitted row it runs a filter query, a `group by`, a join with both sides `committed.`, and a join with only one side `committed.`, and expects only the committed rows. Before each it checks that the same query without `committed.` does read the view, so the test cannot pass just because no view matched.

Seen failing: on the filter query with no fix; on the both-sides join with the join guard removed; on the one-side join with the guard weakened to require both sides. The `group by` query was not seen failing separately; it goes through the same guard as the filter query.

Validation: `yarn test` passes in full, `yarn workspace @quereus/quereus run lint` and `yarn docs:check` pass. After the full run only the new test's setup changed; its spec file and lint were run again. `yarn test:store` was not run.

# For the reviewer

- The test sets `cardinality_feedback` to false. With it on, creating the first two views records the row count of `t`, the join view's body then plans as an index-seek join, and the join arm matches nothing, live or committed. So the ticket's SQL run in its written order in one database does not show the join fault. That missed match only costs speed and is already tracked as the second arm of `debt-mv-shape-analysis-blind-to-pushed-predicates`; the same option is used for the same reason in `query-rewrite-join.spec.ts`.
- By inspection only, not tested: a live fragment beside a committed one in the same statement may still be rewritten, because each fragment is analyzed on its own.
- Accepted in the plan: a `committed.` query outside a transaction no longer uses the view either, since its plan is cached and may run later inside a transaction. The comment at the guard says so.
