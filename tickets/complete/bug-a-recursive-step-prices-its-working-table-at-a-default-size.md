---
description: Each round of a recursive query was planned as if it had a thousand rows to look up, even when it started from one, so on a small database every round read a whole table. The round is now planned from the number of rows the query starts with.
architecture: docs/optimizer-costing.md
files:
  - packages/quereus/src/planner/rules/cte/rule-recursive-working-table-rows.ts   # new rule; its header carries the tradeoff NOTE
  - packages/quereus/src/planner/util/relative-rows.ts   # nestedLoopSideRows and isSizedFromRecursionStart: the guard both join rules share
  - packages/quereus/src/planner/util/rewrite-nodes.ts   # memoized iterative re-mint, extracted from required-columns.ts
  - packages/quereus/src/planner/analysis/required-columns.ts
  - packages/quereus/src/planner/nodes/internal-recursive-cte-ref-node.ts   # optional estimatedRows, withEstimatedRows
  - packages/quereus/src/planner/nodes/recursive-cte-node.ts   # comment only
  - packages/quereus/src/planner/optimizer.ts   # RULE_MANIFEST entry, Physical pass
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts
  - packages/quereus/src/planner/rules/join/rule-monotonic-merge-join.ts
  - packages/quereus/test/optimizer/index-nested-loop.spec.ts   # last describe block
  - docs/optimizer-costing.md
  - docs/optimizer-joins.md   # "Recursive sides"
  - docs/optimizer-rules.md
  - docs/optimizer.md
difficulty: medium
repro: verified
---

# Size a recursive step's working table from the start rows

## What landed

In a `with recursive` query, the *working table* is the set of rows the previous round produced. The recursive step reads it through `InternalRecursiveCTERefNode`, which had no row estimate, so join selection priced it at `tuning.defaultRowEstimate` (1000) and scanned the joined table every round.

- The Physical-pass rule `recursive-working-table-rows` copies the base case's row count onto the recursive case's references to that recursion's working table. An unknown base count stays unknown, and so does the CTE's own total.
- That count describes the first round only. `nestedLoopSideRows` therefore prices a side that rests on it at no less than 1000 rows, for the plain nested loop alone, whose cost is the product of its sides. Hash, merge and index-nested-loop use the count as is.
- `rewriteNodes` is the rebuild loop taken out of `stampRequiredColumns`, now shared by both callers.

A climb from one known start row over a 500-row table now does 3 seeks where it used to scan 2,000 rows (measured in the implement stage).

## Review findings

**Fixed in this pass**

- *The guard missed a finished recursion whose start count is unknown.* It looked only for a working-table reference carrying a count, but `relativeRows` prices any finished recursion through its base case. A recursion starting from `select min(id) from t`, with `t` never analyzed, has no recorded count and a relative count of 1, so a join over the finished recursion still took a plain nested loop (about 250,000 row visits on 500 rows). The guard now also recognises a `RecursiveCTENode`. That query went from about 200 ms to 23 ms and a `max(...)` variant from 234 ms to 42 ms (single runs). One test added, and `docs/optimizer-joins.md` corrected.

**Tripwire recorded**

- The guard also applies above an operator that bounds the recursion again, such as `max(id)` or `limit 1` over it, where the small count is right. Such a side gets a hash join over one row. `NOTE:` at `isSizedFromRecursionStart` in `relative-rows.ts`.

**Checked, nothing to change**

- *Stale results from newly enabled caching.* The nested-loop cache rule refuses any side touching a CTE or working table, whatever its size. The other readers of a row estimate (key-set seek, batched fan-out, caching advisory) use it only for cost or buffer sizing.
- *A guess read as a proof.* Two places treat an estimate of exactly 1 as proof of a single row, but only for a relation with no columns, which a working table never is.
- *Result correctness.* Nested recursion, two references to the working table in one step, `in (select ...)` over it, left join, an empty start, a limit on the recursion, and an aggregate over the finished recursion all ran without error, with the same rows whether or not the table had been analyzed. An inner recursion that starts from the outer working table keeps the default size, as the rule's header says.
- *`stampRequiredColumns` refactor.* Same traversal and same stamping condition as before.
- *Wide descents getting slower.* Already recorded as a `NOTE:` in the rule's header with measurements and what to try first. Not refiled.
- *No separate test for the guard in `rule-monotonic-merge-join.ts`.* It is one call to the shared helper, which is tested through the other rule, and a wrong answer there only declines a merge join. None added.
- *Docs.* `optimizer.md`, `optimizer-rules.md` and `optimizer-costing.md` match the code.

**Tickets filed:** none. The one defect found was fixed here, and nothing else met the filing bar.

## Validation

- `packages/quereus`: 11,454 passing, 23 pending (the implement-stage count plus the new test), run as parallel shards covering every spec file.
- Logic tests against the LevelDB store, which the implement stage had not run: 400 passing, 7 pending.
- Fork, context and representation strict modes, also not run before: logic tests plus `index-nested-loop.spec.ts`, 465 passing in each. The rest of the suite was not run in those modes.
- Every other package's `test` script, eslint, the test-file type check, `tsc -b tsconfig.build.json` and `yarn docs:check` all pass.
- Not run: planning time for the guard's subtree walk was not measured. Columns-strict mode was not repeated, because this pass did not touch that code.
- For anyone sharding the suite: do not use Mocha's `dot` reporter. `test/cross-platform/browser.spec.ts` removes `globalThis.process` on purpose, which stops that reporter partway and still exits 0. The project's default `min` reporter is not affected.
