description: Reading one row by key from a view built on a stack of nested views took tens of seconds to plan. One optimizer check re-walked the same part of the query plan over and over; it now asks the shared helper that already answers the question, and a sentinel test guards the cost.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/planner/rules/cache/rule-mutating-subquery-cache.ts   # the fix: private walk deleted, shared helper called, NOTE at the call site
  - packages/quereus/src/planner/framework/characteristics.ts   # `PlanNodeCharacteristics.subtreeHasSideEffects` (l.49-62) — unchanged, now this rule's predicate too
  - packages/quereus/test/performance-sentinels.spec.ts   # new sentinel at l.178-219
  - docs/optimizer-rules.md   # l.28 — expanded `ruleMutatingSubqueryCache` entry
repro: verified at HEAD 5ee090220 — 30,035 ms before / 128 ms after, both measured by the new sentinel
---

# What changed

`ruleMutatingSubqueryCache` asks whether a join's right side contains a write, so it can materialize that side rather than re-run the write per outer row. It answered with a private recursive walk that descended `node.getChildren()` and then `node.getRelations()` as well (the second loop labelled "preserved for compatibility"). For a relational node the two lists overlap — for a join they coincide — so every relational subtree below the join was walked twice per level, with no short-circuit, making a read-only plan the worst case.

Three edits:

- **`rule-mutating-subquery-cache.ts`** — `containsOperationsWithSideEffects(rightSide)` → `PlanNodeCharacteristics.subtreeHasSideEffects(rightSide)`; the private helper and its doc comment are deleted (nothing else referenced it). A `NOTE:` at the call site carries the survey of why the shared helper's `getChildren()`-only walk answers this question, so the next reader does not re-add the `getRelations()` descent. No import change was needed — the module already imported `PlanNodeCharacteristics`.
- **`performance-sentinels.spec.ts`** — one new sentinel, `Side-effect audit over a stack of nested views`, beside the `Correlation detection over a deep join spine` sentinel that guards the first instance of this class.
- **`docs/optimizer-rules.md` l.28** — the one-line entry expanded to state what the rule gates on and why the walk is `getChildren()`-only.

# Measured

Both numbers come from the new sentinel on this machine, not from a separate harness:

| | planning time for `select * from lvl5 where id = 1` |
|---|---|
| old walk restored in place | 30,035 ms (sentinel fails) |
| as shipped | 128 ms, including the fixture's six `create view` statements (sentinel passes) |

The pre-fix figure was produced by temporarily putting the deleted walk back into the rule and running the sentinel against it; that temporary edit was reverted and the file is byte-identical to the shipped version.

# No behaviour change

- `select op, detail from query_plan('select * from lvl5 where id = 1')` over the 5-level fixture returns **113 plan rows**, matching the pre-fix count recorded in the implement ticket.
- `insert into dst select id, v from src` still lands both rows (the rule's own path: a write reached through the cache).
- `yarn workspace @quereus/quereus test` — **11,408 passing, 23 pending, 0 failing**.
- `yarn workspace @quereus/quereus run lint` — clean (exit 0).

# What to check in review

- **The soundness survey in the `NOTE:`** is the load-bearing claim: that no node reports `physical.readonly === true` while exposing a write-bearing relational input *only* through `getRelations()`. The survey names Insert / Delete / Update / DmlExecutor / ConstraintCheck / AddConstraint / AlterTable as the full set of nodes whose `getRelations()` is not a subset of `getChildren()`, each hiding only a `TableReferenceNode` (OPT-009), and each but `ConstraintCheckNode` declaring `readonly: false` on itself. This was inherited from the implement ticket's analysis and from the matching survey at `rule-predicate-pushdown.ts:158-168`; **it was not independently re-derived from the node classes during this implementation.** Worth a spot-check against `getRelations()` overrides in `planner/nodes/`.
- **`subtreeHasSideEffects` over `hasSideEffects`.** The constant-time `PlanNodeCharacteristics.hasSideEffects` would also pass every test here, because `physical.readonly` propagates as AND-of-children. The linear helper was chosen deliberately to keep the defensive belt its own doc comment describes (a node failing to forward `readonly` through its `computePhysical` override — `TableFunctionCallNode` pins `readonly: true` regardless of children). That is a cost/robustness tradeoff worth a second opinion, not a necessity.
- **The sentinel's bound.** 2 s against a 128 ms measured cost. That is ~16x headroom on the shipped path (not the 36x the implement ticket projected from a 55 ms figure measured through a different seam — the sentinel's own timer includes the fixture's view creation). The pre-fix cost exceeds it by 15x, so it still discriminates decisively in both directions; a reviewer may still prefer a tighter or looser bound.
- **Sentinel runtime.** The passing case adds ~130 ms to the suite. The failing case takes ~30 s, which is why the `describe` carries `this.timeout(60_000)` like its neighbour.

# Tests

| Test | What it verifies |
|---|---|
| `performance-sentinels.spec.ts` → `Side-effect audit over a stack of nested views` → `plans a keyed read of a 5-deep view stack in linear, not exponential, time` | Planning a keyed read through five nested views stays well under 2 s — i.e. the side-effect audit below a join does not re-walk subtrees per level. Confirmed to fail (30,035 ms) with the deleted walk restored. |

No other test was added. The swap itself is covered by the 2,062 existing `test/optimizer/*.spec.ts` assertions plus the plan-identity and write-path checks above; a unit test asserting "this rule calls that helper" would test wiring.

# Known gaps

- **No test pins the soundness survey.** Nothing fails if a future node starts hiding a write-bearing relational input behind `getRelations()` while reporting `readonly: true` — the `NOTE:` is the only guard. A boundary invariant (an assertion that `getRelations()` is a subset of `getChildren()` for every `readonly: true` node) would close the class for both this rule and `rule-predicate-pushdown`, but no such check exists and none was added here. If a reviewer judges it past the filing bar, it is a `debt-` ticket, not a change to this diff.
- **The 5-level fixture is synthetic.** The original six-view SiteCAD-shaped query that surfaced the bug is not in the repo and was not re-measured during this implementation; the implement ticket records it at 7,311 ms pre-fix.
- **The existing `NOTE:`s in this rule were left alone** — the dropped-`existence` note on the raw `JoinNode` constructor and the streaming-first `CacheNode` note both still stand and are untouched by this change.

# Downstream

Once this ships, SiteCAD can withdraw its rule telling authors to write irrigation views as a grouped union to avoid this shape (SiteCAD ticket `quereus-a-key-filter-on-a-join-over-a-deep-view-takes-seconds-to-plan`).
