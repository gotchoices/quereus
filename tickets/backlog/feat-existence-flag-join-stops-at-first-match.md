description: Asking whether a row has any related rows reads every related row it has, when finding one would answer the question — so a parent with 10,000 children reads 10,000 rows to produce a single yes.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/runtime/emit/join.ts   # `driveFromLeft` ~l.108-125: already breaks on first match for semi/anti; the existence-flag left join does not
  - packages/quereus/src/planner/nodes/join-node.ts   # `JoinNode.existence` / `ExistenceColumnSpec` — where a match-once marker would live
  - packages/quereus/src/planner/rules/subquery/rule-subquery-decorrelation.ts   # `decorrelateExistsInProjection` builds the Project+Distinct fan-out guard this would replace
  - packages/quereus/src/parser/parser.ts   # ~l.1326: `exists left/right as` is user-writable SQL, so match-once cannot be inferred from `hasExistenceColumns`
  - docs/optimizer-rules.md   # the `exists-in-select-decorrelation` entry's "Fan-out guard" paragraph
severity: edge-case
likelihood: normal-use
tradeoffs: It adds a semantics-bearing field to JoinNode and a branch to the join emitter — both load-bearing for every join in the engine — to save reading the related rows of one parent, which is usually a small number; the already-filed scan fix removes the unbounded part of the cost.
----

# Why this is left over

A correlated `exists` / `not exists` in a select list becomes a LEFT join carrying a match-flag column (`ruleExistsInSelectDecorrelation`). The join emitter drives a flag join as a plain left join: it keeps scanning the right side after a match and emits one output row per matching right row. So the rewrite has to collapse the right side to at most one row per correlation key — a projection onto the key columns under a `Distinct` — purely to stop the outer row fanning out.

`implement/bug-exists-in-select-list-reads-whole-inner-table` makes that right side reachable by a per-outer-row index seek, which removes the unbounded cost: the join stops reading the whole table and reads only the rows matching the key. What remains is that it reads *all* of them. Measured on that ticket's fixture (`Fence` 3 rows, `FenceSection` 500 rows with `fence_id` alternating 1 and 2, index on `fence_id`), with the seek in place:

- fence with no sections: 0 inner rows — already optimal
- fence with 250 sections: 250 inner rows, where the same question written as `(select 1 from FenceSection x where x.fence_id = s.id limit 1) is null` reads 1

The flag only needs to know whether a match exists, so the first one settles it.

# What would change

The emitter's `driveFromLeft` already has the shape: for `semi` it breaks out of the right-side loop on the first row that meets the condition. An existence-flag left join wants the same break, plus the null-extension pass for an outer row that matched nothing — which it already does.

Doing that removes the need for the `Distinct` collapse entirely, so `decorrelateExistsInProjection` would emit the key projection alone. That projection is also what makes the break *observationally* safe: the right side is projected onto exactly the correlation key columns, and the join condition pins those to the outer row's values, so every matching right row carries identical content and which one the join stops at cannot be observed.

The complication is that `exists left as <name>` / `exists right as <name>` is a user-writable join clause (`parser.ts` ~l.1326), and a user's existence join must keep fanning out like any other left join. So match-once cannot be derived from `hasExistenceColumns` — it needs an explicit marker on `JoinNode` that only the decorrelation rule sets, threaded through `withChildren`, and honoured by the physical-property propagation (a match-once join does not fan its left side out, which `propagateJoinFds` could exploit but at minimum must not contradict).

# Promotion

Promote when a select-list existence test over a parent with many children shows up as a cost. Until then the plan is correct and, once the scan fix lands, proportional to the matching rows rather than to the table.
