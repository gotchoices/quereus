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

# Things to know

- The test sets `cardinality_feedback` to false. With it on, the join view's body plans as an index-seek join and the join arm matches nothing, live or committed. That missed match only costs speed and is tracked in `debt-mv-shape-analysis-blind-to-pushed-predicates`.
- Accepted in the plan: a `committed.` query outside a transaction no longer uses the view either, since its plan is cached and may run later inside a transaction. The comment at the guard says so.

## Review findings

**Checked**

- Every arm of the rewrite rule. The projection and aggregate arms both reach the table only through `walkScanFilterChain`, and the join arm only through `analyzeJoinQueryFragment`, so the two guards cover all of them. A whole statement run as a committed read is not affected: there every scan, the view's included, reads committed rows.
- By running, inside an open transaction with a matching view: `except` between a live and a committed fragment, a join of a live with a committed subquery, a CTE and a `distinct` over `committed.t`. All rows were right, and the live fragment beside a committed one was still answered from the view. This settles what the handoff had by inspection only.
- The edition: 2 at tag `v6.5.0`, so 3 is right. The new test: one behaviour, not vacuous, kept as it is.

**Found and fixed here (minor)**

- The comment on the clean-shutdown marker in `packages/quereus-store/src/common/key-builder.ts` still showed edition 2 in its example. It now shows 3, like `docs/mv-backing-host.md`.

**Found and filed (major)**

- The planner's foreign-key rules make the same mistake: `t join committed.p`, `exists` and `not exists` with only one side `committed.` are left out as if the foreign key guaranteed a match, so the rows are wrong. Reproduced in both directions, with and without a materialized view present. It is an older fault in `lookupCoveringFK`, outside this change. That function was already claimed by `backlog/bug-the-planner-leaves-out-a-join-or-a-distinct-that-is-needed`, so it was added there as a row with its reproduction. It can make an assertion on a transition pass when it should fail, which is a reason to promote that ticket.

**Tripwires:** none. Nothing found depends on a later condition.

**Validation:** `yarn test` passes in every workspace with no failures; `yarn workspace @quereus/quereus run lint` and `yarn docs:check` pass. `yarn test:store` was not run: `committed.` reads on the store are wrong for a separate, tracked reason (`bug-store-committed-ref-sees-uncommitted-rows`).
