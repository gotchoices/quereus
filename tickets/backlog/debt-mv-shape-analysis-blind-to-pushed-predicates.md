---
description: The code that decides how to cheaply keep a materialized view up to date inspects the view query's plan and only recognises the cheap strategy while the WHERE clause sits in one particular spot — so a recent optimizer improvement that relocates the WHERE has to be switched off during that inspection. Teach the inspection to recognise the relocated WHERE so the switch-off can be removed.
files:
  - packages/quereus/src/core/database-materialized-views-plan-builders.ts   # ANALYSIS_DISABLED_RULES — the switch-off
  - packages/quereus/src/core/database-materialized-views-analysis.ts        # bodyWhereReferencesLookup (~line 351)
  - packages/quereus/src/planner/analysis/coverage-prover.ts                 # resolveFullScanTableRef (~652), walkToConstrainedBase (~413), proveOneToOneJoin (~473)
  - packages/quereus/test/incremental/maintenance-equivalence.spec.ts        # "join-residual partial-WHERE plan selection" guards the outcome
  - packages/quereus/test/query-rewrite-join.spec.ts                         # the select*-reshape test holds the body's plan fixed to dodge the second arm below
  - docs/mv-maintenance.md                                                   # § 'join-residual' — documents the suppression
difficulty: hard
tradeoffs: The suppression works - maintenance strategies are chosen correctly today - so this only buys the removal of a rule-disable list, at the cost of teaching the coverage prover to see through pushed-down predicates.
---

# Materialized-view maintenance analysis is pinned to a pre-pushdown plan shape

## What is going on

A materialized view is a query whose answer is stored. When a source table changes, the
engine has to update that stored answer. It picks a *strategy* for doing so, and the good
strategies only touch the few rows affected by the change; the fallback ("full rebuild")
re-runs the entire view query on every write.

The strategy is chosen by **inspecting the shape of the view query's optimized plan**. Two
of those inspections assume the query's `WHERE` clause appears as a distinct filtering step
sitting at or above the join:

- `bodyWhereReferencesLookup` asks "does the `WHERE` mention the looked-up table?", and finds
  the `WHERE` by looking for filter steps at or above the join. It cannot see a condition
  that has been absorbed into a table-access step further down.
- The join coverage prover's `resolveFullScanTableRef` requires the looked-up side of the
  join to still expose that table's **complete** row set, so it refuses the moment a filter
  appears on that side.

`join-predicate-pushdown` (landed by `feat-filter-pushdown-through-join`) moves a `WHERE`
condition that mentions only one of the joined tables down onto that table's side of the
join — exactly the relocation both inspections cannot follow. The consequence is not a wrong
answer: an affected foreign-key join view silently loses its cheapest (upsert-only) handling of
writes to the looked-up table — to the candidate diff (an extra read of the driving table per
changed key, since `mv-maintains-join-that-drops-unmatched-rows`), or to the full-rebuild
strategy when that does not fit, where each write re-runs the whole view query.

## What ships today

`buildMaintenancePlan` builds its inspection plan with that one optimizer rule disabled
(`ANALYSIS_DISABLED_RULES`). That restores the previous
strategy choice and is correct — the plans that actually run are compiled separately through
the full optimizer and do keep the pushdown. It is a workaround, not a fix, and it carries
two liabilities:

1. **It is a standing coupling.** Any future optimizer rule that relocates a view body's
   `WHERE` relative to its join breaks the same two inspections and must be added to the same
   list. The failure is silent — results stay correct, maintenance just gets slow.
2. **The blind spot is unrepaired and now untestable.** With the rule disabled for this path,
   `bodyWhereReferencesLookup` never meets a relocated condition, so nothing exercises (or
   fixes) its inability to look inside a table-access pipeline.

## What to build

Make the two inspections read the view body's `WHERE` regardless of where the optimizer put
it, then delete `ANALYSIS_DISABLED_RULES` and its call-site arguments (and the
`optimizeForAnalysis` `disabledRules` parameter, if nothing else wants it).

Two halves, and they are not equally easy:

- **`bodyWhereReferencesLookup`** — mechanical. It needs to collect conditions from the
  table-access pipeline on each side of the join as well as from filter steps above it.
- **The coverage prover's lookup-side strictness** — a soundness question, and the reason
  this is filed rather than fixed. `resolveFullScanTableRef` refusing a filtered lookup side
  is deliberate for its original caller. But the sibling descent `walkToConstrainedBase`
  already treats a filter on the *driving* side as transparent, so the two sides are held to
  different standards. Whoever picks this up must decide, with an argument, whether the
  `proveOneToOneJoin` caller may treat a lookup-side filter as transparent too — and if it
  may not, this ticket reduces to its first half plus a different way of classifying the
  body (e.g. classify from the view's original SQL statement rather than from a plan shape).

## Expected behaviour when done

- A materialized view whose body is a 1:1 join with a `WHERE` on either side still selects
  the bounded-delta (`join-residual`) strategy, with no optimizer rule suppressed anywhere in
  the analysis path.
- The existing guard — `maintenance-equivalence.spec.ts` § "join-residual partial-WHERE plan
  selection" — passes unchanged, and gains a companion asserting the same selection for a
  body whose `WHERE` names the lookup table.

## How it was found

Review of `feat-filter-pushdown-through-join`. The implementer flagged the workaround and
asked for a second opinion; the reviewer agreed the workaround was the right call for that
ticket's scope and filed the real fix here.

## Second arm: the same strictness refuses a *seek* lookup side (found 2026-12-09)

`resolveFullScanTableRef` refuses the lookup side of a 1:1 join whenever that side is not a plain full scan. A filter is one way to fail it (above); an `IndexSeek` is another, and it is the shape the optimizer picks as soon as it knows the driving table is small — a seek per outer row then beats hashing the lookup table whole. The read-side **query rewrite** arm hits this, not just maintenance: `matchJoinFragmentToMv` reads the view body's *fully optimized* plan, so the body's physical join choice decides whether the rewrite is recognised at all.

Measured on this tree. A 2-row `orders` joined to `customers` on a NOT-NULL foreign key, with `jstar` materializing `select *` over the join:

- Before anything scans the tables, the body plans as `HashJoin(IndexScan(orders), IndexScan(customers))`, `proveOneToOneJoin` succeeds, and the rewrite fires.
- After one query scans `orders` in full — which records its exact size of 2 (`2-exact-row-counts-of-small-tables-are-recorded`) — the body plans as `Join(IndexScan(orders), IndexSeek(customers))`, `proveOneToOneJoin` fails `shape`, and the rewrite silently forgoes. Rows stay correct; the query recomputes from the base tables.

So the class is "the prover's lookup-side rule is stated over a physical shape the cost model is free to change", and it has at least three members: a pushed-down filter, a cache, and a seek. The cache member is fixed — `resolveFullScanTableRef` now walks through a `CacheNode`, which replays its source's rows exactly and so is transparent to a row-set question (landed with the exact-row-counts ticket; see the function's doc comment). The seek member is the same soundness question this ticket already poses, in a slightly easier form: a seek on the lookup table's primary key, keyed by exactly the join's equi-pair columns, returns each driving row's matching parent row, so the FK argument goes through — but proving that means relating the seek's bound columns to the join's equi-pairs, which nothing in the prover does today.

Evidence for whoever picks this up: `test/query-rewrite-join.spec.ts`'s select*-reshape test now sets `cardinality_feedback = false` purely to keep the body planning as a hash join. Removing that line should be part of this ticket's done condition.
