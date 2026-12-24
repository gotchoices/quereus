---
description: Each round of a recursive query was planned as if it had a thousand rows to look up, even when it started from one, so on a small database every round read a whole table. The round is now planned from the number of rows the query starts with.
architecture: docs/optimizer-costing.md
files:
  - packages/quereus/src/planner/rules/cte/rule-recursive-working-table-rows.ts   # new rule; its header carries the tradeoff NOTE
  - packages/quereus/src/planner/util/relative-rows.ts   # nestedLoopSideRows: the guard both join rules share
  - packages/quereus/src/planner/util/rewrite-nodes.ts   # new: memoized iterative re-mint, extracted from required-columns.ts
  - packages/quereus/src/planner/analysis/required-columns.ts   # stampRequiredColumns now calls rewriteNodes
  - packages/quereus/src/planner/nodes/internal-recursive-cte-ref-node.ts   # optional estimatedRows, withEstimatedRows
  - packages/quereus/src/planner/nodes/recursive-cte-node.ts   # comment only
  - packages/quereus/src/planner/optimizer.ts   # RULE_MANIFEST entry, Physical pass
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts   # nlCost uses the guard
  - packages/quereus/src/planner/rules/join/rule-monotonic-merge-join.ts   # nlC uses the guard
  - packages/quereus/test/optimizer/index-nested-loop.spec.ts   # two tests, last describe block
  - docs/optimizer-costing.md
  - docs/optimizer-joins.md   # "Recursive sides"
  - docs/optimizer-rules.md
  - docs/optimizer.md
difficulty: medium
repro: verified
---

# Size a recursive step's working table from the start rows

## What changed

In a `with recursive` query, the *working table* is the set of rows the previous round produced; the recursive step reads it through `InternalRecursiveCTERefNode`. That node had no row estimate, so join selection priced it at `tuning.defaultRowEstimate` (1000) and scanned the joined table each round.

- **Stamp.** A new Physical-pass rule on `RecursiveCTE` (`recursive-working-table-rows`) copies the base case's row count onto the recursive case's references to that recursion's working table, matched by table descriptor. An unknown base count stays unknown. The CTE's own total stays `undefined`.
- **Guard.** The count describes the first round only, and the plain nested loop's cost is the product of its sides. `nestedLoopSideRows` therefore prices a side whose subtree reads a stamped working table at no less than 1000 rows, for the plain nested-loop cost alone, in both join rules. Hash, merge and index-nested-loop use the count as is.
- **Shared helper.** `rewriteNodes` is the rebuild loop that was inside `stampRequiredColumns`, extracted so both callers use one copy. `stampRequiredColumns` is meant to behave exactly as before.

## Measured

Rows read from the joined 500-row table, before and after, using the queries in the original report:

| query | before | after |
|---|---|---|
| climb from `F` (one row, size known) | 2,000 scanned | 3 seeks |
| climb from `E where id = 4` | 2,000 scanned | 3 seeks |
| climb from `select 4, 4` | 2,000 scanned | 3 seeks |
| climb from `json_each('[4]')` | 2,000 scanned | 12 scanned (merge join) |
| descent, no index on `parent` | hash join, 4,500 scanned | the same |
| finished descent joined to the table, no index | nested loop, 250,000 cached-row visits, 174 ms | hash join, 14 ms |

The last row goes beyond the ticket. The guard walks the whole side, so it also covers a query that joins the *finished* recursive CTE, whose relative count already came from its base case. That plan was bad before this change. Timings are single runs.

## Tests added

Both are in `test/optimizer/index-nested-loop.spec.ts`, under "joins over a recursion sized from its start rows":

- *seeks the joined table when a climb starts from one row*: the reported case. The step's only read of the table is a seek, and the result is right. Fails with the rule disabled.
- *never picks a plain nested loop on the start count, in the step or over the finished recursion*: the guard. Fails with the guard disabled.

## Validation

- `yarn workspace @quereus/quereus test`: 11,453 passing, 23 pending.
- Every other package's `test` script passes. `yarn lint` in `packages/quereus`, `yarn docs:check` and `tsc -b tsconfig.build.json` are clean.
- Columns-strict mode, run because `stampRequiredColumns` was refactored: all specs pass, run in parts. The first attempt, alongside a second full suite, failed in `bench-tempdir.spec.ts`: that test sweeps temp directories of exited processes, and the two suites swept each other's. It passed when run in only one of them.

## Gaps and points to check

- **`yarn test:store` was not run**, nor were the fork, context and representation strict modes. The store module declares real latencies, so its plans for recursive steps can differ from the memory plans tested here.
- **Wide descents can get slower.** They now seek where one scan per round is cheaper (93 ms against 25 ms on a root with 2,999 children, measured during the fix stage, not repeated here). The `NOTE:` in the rule's header records this, the larger effect on storage with a per-seek delay, and what to try first.
- **The guard in `rule-monotonic-merge-join.ts` has no test of its own.** Without it that gate could decline a merge join it should take; the other rule would then choose among the rest.
- **Nested recursion** is not tested. By reading the code, an inner recursion whose start rows read the outer working table keeps the default size, as before.
- **The guard walks a side's subtree** whenever that side is priced below 1000 rows, for every equi-join. The rule already does similar walks (`readsColumnsOf`). Planning time was not measured.
