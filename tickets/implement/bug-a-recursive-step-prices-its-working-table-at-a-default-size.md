---
description: Each round of a recursive query is planned as if it had a thousand rows to look up, even when it starts from one, so on a small database every round reads a whole table instead of looking up a few rows. Plan the round from the number of rows the query starts with.
architecture: docs/optimizer-costing.md
files:
  - packages/quereus/src/planner/nodes/internal-recursive-cte-ref-node.ts   # the working-table leaf: gains an optional row estimate
  - packages/quereus/src/planner/nodes/recursive-cte-node.ts   # NOTE above withChildren: CTE total stays unknown; reword its last sentences
  - packages/quereus/src/planner/optimizer.ts   # RULE_MANIFEST: one new Physical-pass entry on PlanNodeType.RecursiveCTE
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts   # nlCost needs the growth guard
  - packages/quereus/src/planner/rules/join/rule-monotonic-merge-join.ts   # nlC needs the same guard
  - packages/quereus/src/planner/util/relative-rows.ts   # how an unknown join side is priced; natural home for the guard's helper
  - packages/quereus/src/planner/analysis/required-columns.ts   # stampRequiredColumns / rebuildNode: the memoized iterative re-mint to copy or share
  - packages/quereus/test/optimizer/index-nested-loop.spec.ts   # plan-shape helpers (correlatedSeekJoins)
  - docs/optimizer-costing.md   # "What relays, and what deliberately does not"
  - docs/optimizer-joins.md   # "Side row counts"
  - docs/optimizer-rules.md   # rule listing
difficulty: medium
repro: verified
---

# Size a recursive step's working table from the start rows

## Cause (verified)

In a `with recursive` query, the *working table* is the set of rows the previous round produced; the recursive step reads it through `InternalRecursiveCTERefNode`. That node reports no row estimate, so `relativeRows` prices it at `tuning.defaultRowEstimate` (1000; the 500 in the SiteCAD log is that after the step's `where` halves it). At 500 outer rows a hash join over a whole scan of a 500-row table (600) beats a seek per row (900), whatever the working table really holds.

Reproduced in Quereus alone with memory tables: `E (id integer primary key, parent integer null)`, 500 rows in chains of four, `F (id integer primary key)` holding one leaf, both tables read once so the engine knows their sizes:

```sql
with recursive chain(b, p) as (
  select F.id, F.id from F
  union
  select C.b, P.parent from chain C join E P on P.id = C.p where C.p != 1
) select * from chain C where C.p is null
```

`row_trace` rows for `E`, today and with a prototype of the design below:

| start rows come from | today | prototype |
|---|---|---|
| `F`, size known | 2,000 scanned | 3 seeks |
| `F`, size never learned | 2,000 scanned | 2,000 scanned (estimate still unknown) |
| `E where id = 4` | 2,000 scanned | 3 seeks |
| `select 4, 4` | 2,000 scanned | 3 seeks |
| `json_each('[4]')` | 2,000 scanned | 12 scanned (merge join) |

## Design

**1. Stamp the estimate.** Give `InternalRecursiveCTERefNode` an optional row estimate, exposed through both the `estimatedRows` getter and `computePhysical`. Add a Physical-pass rule on `PlanNodeType.RecursiveCTE` that reads `physicalSourceRows(base.physical, base)` for the base case and re-mints the refs in the recursive case whose `workingTableDescriptor` is this CTE's `tableDescriptor`.

- The Physical pass is the right place. It runs bottom-up, so the base case already has its physical access nodes, and it finishes before PostOptimization, where joins are chosen. Setting the number when the query is built is too early: the start `where id = 4` has no seek yet and would be sized at half the table.
- An unknown base count stays `undefined`; do not substitute a default.
- The rule must return null when the refs already carry the number, or it refires.
- Preserve the ref's attributes (ids included), relation type, descriptor and alias. Re-mint only the ancestors of a changed ref, each once, so shared subtrees stay shared.
- Match on the descriptor. The same node class serves view-write key captures (`makeMultiSourceKeyRef` in `mutation/multi-source.ts`), which stay unstamped.
- `RecursiveCTENode` itself keeps reporting `undefined`: its total is still not derivable.

**2. Never let the first-round count justify a plain nested loop.** The base count is what the first round holds; later rounds can be far larger. Without this guard the fix causes a serious regression. Walking *down* a 500-row tree with no index on `parent` (`from d join E K on K.parent = d.id`), an estimate of 1 made the planner choose a nested loop: 250,000 cached-row visits and about 180 ms, against 1,500 rows and about 10 ms today.

In both join rules, when a side's subtree reads a stamped working table, price that side at `max(rows, tuning.defaultRowEstimate)` **for the plain nested-loop cost only**. Hash, merge and index-nested-loop use the estimate as is. At 1000 rows the nested loop loses to hash as it does today. Use one shared helper so the two rules cannot disagree. Joins with `exists … as` flags compare only nested loop with index-nested-loop, and the guard pushes those toward the seek, which is wanted.

The other candidates need no guard in memory because their cost is linear in the working table. Measured on an indexed descent over 3,000 rows (median of 7):

| tree | hash (today) | seeks |
|---|---|---|
| 8-deep chain | 25.8 ms | 2.8 ms |
| three levels, wide | 69.2 ms | 75.3 ms |
| root with 2,999 children | 25.3 ms | 93.4 ms |

## Tradeoffs to record

- **Base count, not a multiple of it.** PostgreSQL assumes the working table averages 10 times the start rows. The plain count is measured rather than invented, and it is an upper bound on every round for a climb through a key, the reported case. Leave a `NOTE:` at the rule: if wide descents regress, a tuning multiplier is the first thing to try.
- **Storage with a real per-seek delay.** A very wide descent now seeks where it used to scan each round. From the declared presets (not measured), 3,000 seeks at `browserIdb`'s 1 ms is about 3 s, against about 30 ms per scan. Large tables already get this plan today. Put this condition in the same `NOTE:`.
- **Nested recursion.** An inner recursive CTE whose own start rows read the outer working table is visited before the outer ref is stamped, so it stays at the default. Harmless; mention it in the rule's comment.

## Evidence that existing plans hold

With every recursion working table forced to 1 row and no guard, `logic.spec.ts` (407), `test/plan` + `test/planner` (1,296) and `test/optimizer` (2,066) all pass. The other test directories were not run that way.

Trap when prototyping: `addRuleToPass` pushes onto pass objects shared by every `Database` in the process, so a rule added to one instance affects all of them.

## TODO

- Add the optional estimate to `InternalRecursiveCTERefNode`, relayed by the getter and `computePhysical`.
- Add the Physical-pass rule and its `RULE_MANIFEST` entry, with a side-effect justification (only an estimate changes).
- Add the shared nested-loop guard and use it in `rule-join-physical-selection.ts` and `rule-monotonic-merge-join.ts`.
- Add the reproduction as a test: the climb above, sizes known, seeks `E` and never scans it.
- Add a guard test: the unindexed descent from a one-row start does not become a plain nested loop.
- Reword the NOTE in `recursive-cte-node.ts`: the total is unknown, but the step's working table is sized from the base case.
- Update `docs/optimizer-costing.md`, `docs/optimizer-joins.md` (Side row counts) and the rule listing in `docs/optimizer-rules.md`.
- Run build, lint and the quereus tests.
