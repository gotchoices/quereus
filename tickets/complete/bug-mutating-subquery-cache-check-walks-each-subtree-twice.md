description: Reading one row by key from a view built on a stack of nested views took half a minute to plan. One optimizer check re-walked the same part of the query plan over and over; it now asks the shared helper that already answers the question, and a timing test guards the cost.
architecture: docs/optimizer-rules.md
files: packages/quereus/src/planner/rules/cache/rule-mutating-subquery-cache.ts, packages/quereus/src/planner/framework/characteristics.ts, packages/quereus/test/performance-sentinels.spec.ts, packages/quereus/test/optimizer/cache-rules.spec.ts, docs/optimizer-rules.md, docs/optimizer-visited-tracking.md, docs/architecture.md
----

# A side-effect check walked each subtree twice per level

## What was wrong

`ruleMutatingSubqueryCache` asks whether a join's right side contains a write, so it can wrap that side in a `CacheNode` and run the write once instead of once per outer row. It answered with a private recursive walk that descended `node.getChildren()` and then `node.getRelations()` as well (the second loop labelled "preserved for compatibility"). For a relational node the two lists overlap — for a join they coincide — so every relational subtree below the join was visited twice per level: 2x per level, 2^depth in total, with no short-circuit on a read-only plan, which is the worst case. Planning `select * from lvl5 where id = 1` over a five-deep stack of views took 30 s.

This is the second instance of the two-accessor walk trap already documented in `docs/optimizer-visited-tracking.md` § Analysis walks need their own dedup; the first was the correlation detector.

## What was built

- **`rule-mutating-subquery-cache.ts`** — the predicate is now `PlanNodeCharacteristics.subtreeHasSideEffects(rightSide)`; the private walk is deleted (nothing else referenced it). That shared helper descends `getChildren()` only and early-exits on the first write.
- **`characteristics.ts`** — `subtreeHasSideEffects`'s doc comment now carries the soundness survey for its narrow walk (which nodes hide a relational input behind `getRelations()`, and why no write can hide there), the cost of widening it, and the condition under which the survey must be re-verified. One home for a fact two rules depend on.
- **`performance-sentinels.spec.ts`** — new sentinel `Side-effect audit over a stack of nested views`, beside the `Correlation detection over a deep join spine` sentinel that guards the first instance of the class. It pins the plan shape (a logical `JoinNode` must survive, or the rule never runs and the timing would pass vacuously) and then the planning time.
- **`cache-rules.spec.ts`** — new test for the rule's own contract: a write on the right of a cross join is wrapped in a `CACHE` and executes once over the whole join, not per outer row.
- **Docs** — `optimizer-rules.md`'s rule entry states what the rule gates on and why the walk is narrow; `optimizer-visited-tracking.md` records the one admissible exception to its "dedupe, do not prune" rule; `architecture.md`'s sentinel list names the planner-complexity sentinels as a kind.

## Measured

Both figures from the new sentinel's own timer on this machine, the pre-fix one taken by restoring the deleted walk in place and reverting it afterwards:

| | plan time for `select * from lvl5 where id = 1` |
|---|---|
| old walk restored | 30,284 ms (sentinel fails) |
| as shipped | 52 ms (sentinel passes) |

The plan is unchanged: 113 nodes either way.

## Review findings

Read the `ticket(implement): bug-mutating-subquery-cache-check-walks-each-subtree-twice` diff first, then the rule, the shared helper, every node class with a `getRelations()` override, and the docs that own this class.

**Checked, nothing found:**

- **The soundness survey — the load-bearing claim.** Re-derived independently rather than trusting the handoff (which said it had not been). Of the 54 node modules declaring `getRelations()`, exactly seven return something outside their `getChildren()`: `InsertNode`, `DeleteNode`, `UpdateNode`, `DmlExecutorNode`, `ConstraintCheckNode`, `AddConstraintNode`, `AlterTableNode` — each hiding exactly one write-target `TableReferenceNode`, which carries no side effect of its own. All but `ConstraintCheckNode` return `readonly: false` from their own `computePhysical`, so the walk answers `true` at the node before the hidden relation could matter; `ConstraintCheckNode` propagates `readonly` from children and its write-bearing input is its `source`, which *is* a child. Also confirmed subset-only for the near misses: `TableAccessNode` (identical lists), `RetrieveNode`, `LensAuxiliaryAccessNode`, `BlockNode`, `SequenceNode`, `ViewMutationNode`, `IndexSeekNode`. The survey holds.
- **Behaviour identity.** With the old walk restored, the same query plans to the same 113 nodes — the new walk is a strict subset of the old one, and the survey above shows the difference is unreachable.
- **The rule still fires.** Probed the positive arm directly, which no test covered: `src s cross join (insert into dst … returning id) w` injects `CACHE` above the write and inserts 2 rows for 4 output rows (the write runs once, not per outer row). Same for a non-equi `left join`. An equi-join lowers to a hash join and the rule correctly declines.
- **`subtreeHasSideEffects` over the constant-time `hasSideEffects`** — the implementer flagged this as a tradeoff wanting a second opinion. Concur with the linear helper: it early-exits, runs once per candidate join over a plan of ~100 nodes, keeps the defensive belt its doc comment describes (`TableFunctionCallNode` pins `readonly: true` regardless of children), and is the signal OPT-003's static guard looks for. No change.
- **Pre-existing `NOTE:`s in the rule** — the dropped-`existence` note on the raw `JoinNode` constructor and the streaming-first `CacheNode` note are both still accurate and untouched; neither revisit condition has tripped.
- **Type safety, resource cleanup, error handling** — no `any`, no new resources (both tests close their `Database` in a `finally`), no error paths added.

**Fixed in this pass (minor):**

- **The sentinel's recorded measurements were wrong and self-contradictory** — "~32x per level" (the doubling is 2x per level; 32x is the total at depth 5) and a "55 ms / ~36x headroom" figure the handoff then contradicted with "128 ms / ~16x". Re-measured both directions myself: 30,284 ms pre-fix, 52 ms shipped, ~38x headroom under the 2 s bound, which the pre-fix cost exceeds by 15x. The handoff's 128 ms was Mocha's wall-clock for the whole test (fixture setup and teardown included), not the planning cost the sentinel times; its "16x headroom" followed from that. Comment corrected.
- **The sentinel could have passed vacuously.** Its timing means nothing if the plan stops carrying a logical `JoinNode` for the rule to gate on — a shape the test's own comment says is delicate. It now asserts the surviving join (one today) before asserting the time, as its neighbour sentinel asserts its spine.
- **A 14-line call-site comment duplicated a survey that also lives in `rule-predicate-pushdown.ts`, and mis-cited OPT-009** (that invariant is about held *expressions* being children; a write-target table reference is neither). The survey moved to `subtreeHasSideEffects`'s doc comment, where the question actually lives and where every caller of the helper meets it (this rule, `ruleNestedLoopRightCache`, `isConcurrencySafe`). The call-site note is now three lines: why the linear helper, and a pointer. `rule-predicate-pushdown.ts` was left alone — its survey answers a different question (hidden attribute ids) and is outside this diff.
- **`docs/optimizer-visited-tracking.md` told the next reader to undo this fix.** Its § Analysis walks need their own dedup says, as a general rule, "Dedupe, do not prune — dropping the `getRelations()` descent changes the answer on nodes where the two lists differ". The fix prunes. Added the exception and its bar: pruning is admissible only for a walk that can prove its answer invariant over the hidden relations, with the proof written down at the walk, and `subtreeHasSideEffects` is the one worked example.
- **`docs/architecture.md`'s sentinel list was stale** — it named only the throughput sentinels, omitting both planner-complexity ones (the correlation-walk sentinel from the first instance of this class, and this one). Replaced the enumeration with the two kinds, so the next walk sentinel has a place to belong.
- **The rule's contract was unverified.** The `Mutating subquery cache` describe in `cache-rules.spec.ts` had three tests, none containing a join with a write-bearing right side — so none of them ran this rule, and the predicate the implement stage swapped had no coverage on its `true` arm. Added one test for the contract (CACHE injected, write executed once). The three existing tests were left in place: they do verify DML correctness end to end, they are pre-existing and passing, and rewriting them is outside this ticket.

**Tripwires parked (no ticket):**

- **Nothing automated pins the soundness survey.** If a future node ever hides a write-bearing relational input behind `getRelations()` while reporting `readonly: true`, this rule and `rule-predicate-pushdown` both go wrong silently. The handoff proposed a `debt-` ticket for a boundary invariant (assert `getRelations() ⊆ getChildren()` for every `readonly: true` node). Declined as a ticket: no such node exists, so the defect is conditional on a change that has not happened, and the invariant as stated would fail today on `ConstraintCheckNode` (which legitimately hides a table reference while reporting `readonly: true`) — the checkable property is the weaker "nothing hidden behind `getRelations()` carries a write", which is what the survey states. Parked as the survey plus an explicit re-verify condition in `subtreeHasSideEffects`'s doc comment, and as the pruning bar in `optimizer-visited-tracking.md`.
- **The 5-level view fixture is synthetic.** The six-view SiteCAD-shaped query that surfaced the bug is not in this repo and was not re-measured; the fix ticket records it at 7,311 ms pre-fix. The sentinel's shape (a left join to an aggregate over the level below, read through a key filter) is what keeps a logical join standing, and that is now asserted.

**No ticket filed**, so nothing needed an arm. The site-claim grep over `tickets/{backlog,fix,plan,implement,review}` for `rule-mutating-subquery-cache.ts`, `characteristics.ts` and `performance-sentinels.spec.ts` turns up only `debt-perf-sentinels-share-bench-workloads` and `feat-bench-scaling-slope-guards`, both about the sentinel suite's relationship to `bench/` rather than about any site this ticket touched. Worth knowing when either is worked: the suite now has a *second* planner-complexity sentinel, so the "same idea as a test" that `feat-bench-scaling-slope-guards` points at is a pair, not a one-off.

Validation: `yarn workspace @quereus/quereus run lint` clean (exit 0); `yarn workspace @quereus/quereus run test` 11,409 passing, 23 pending, 0 failing. Other workspaces and `yarn test:store` were not re-run: outside `packages/quereus/test`, this pass changed only comments and docs, and the implement stage ran the suite green.

## Downstream

SiteCAD can now withdraw its rule telling authors to write irrigation views as a grouped union to avoid this shape (SiteCAD ticket `quereus-a-key-filter-on-a-join-over-a-deep-view-takes-seconds-to-plan`).
