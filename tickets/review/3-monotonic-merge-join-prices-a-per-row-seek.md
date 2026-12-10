description: The rule that recognises a streaming merge join now also prices looking each row up by key, and steps aside when that is cheaper — so a key join to a small table no longer commits to reading a large table end to end.
architecture: docs/optimizer-joins.md#physical-join-algorithm-selection
files:
  - packages/quereus/src/planner/rules/join/rule-monotonic-merge-join.ts   # the cost gate, ~l.134-180: index-NL rivals added, old `NOTE:` replaced by the conservative-comparison argument
  - packages/quereus/src/planner/rules/join/index-nested-loop.ts   # `mirrorEquiPairs` / `mayMirrorIndexNestedLoop` moved here and exported (~l.112-140); module-header probe tripwire updated for the second caller
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts   # the two helpers removed; now imported from index-nested-loop.ts
  - packages/quereus/test/optimizer/monotonic-merge-join.spec.ts   # new `cost gate vs a per-outer-row seek` describe block (~l.202-248)
  - docs/optimizer-joins.md   # new "Two rules can convert one join" paragraph in § Physical Join Algorithm Selection
  - docs/optimizer-rules.md   # `ruleMonotonicMergeJoin` bullet extended with the gate's candidate set and the deferral
----

# What landed

`ruleMonotonicMergeJoin` runs before `ruleJoinPhysicalSelection` on the same node type, and once it mints a `MergeJoinNode` the second rule no-ops (it requires a logical `JoinNode`). Its cost gate priced only merge, hash and a plain nested loop, so a per-outer-row index seek was never considered on any join it accepted. The gate now also builds and prices the index-nested-loop candidate in both orientations and **declines** when one is cheaper, leaving the join for `ruleJoinPhysicalSelection` to build and re-price among its full seven candidates.

Three pieces:

- **Helper move, no behaviour change.** `mirrorEquiPairs` and `mayMirrorIndexNestedLoop` moved from `rule-join-physical-selection.ts` to `rules/join/index-nested-loop.ts`, exported, imported by both rules. `index-nested-loop.ts` gained a type-only `JoinNode` import for the second helper's parameter.
- **The gate.** Builds the un-mirrored candidate with `tryIndexNestedLoop(joinType, node.left, node.right, extracted.equiPairs, leftRows, context)` and, under `mayMirrorIndexNestedLoop`, the mirror with sides and pairs exchanged and `rightRows` as the outer count — the same arguments `ruleJoinPhysicalSelection` passes, including **all** extracted pairs rather than the single driving one, so each candidate priced here is the one that rule will build. Absent candidates cost `Infinity`. Declines when `Math.min(hashC, nlC, indexNLC, mirroredNLC) < mergeC`. Both log messages carry all five figures.
- **The tripwire that fired.** The rule's `NOTE:` predicting this failure is gone, replaced by the argument for what the code now does: the gate compares bare candidate costs against `mergeC`, where `ruleJoinPhysicalSelection` compares drain-charged totals (`cand.cost + leftReadCost` against `mergeC + leftReadCost + rightReadCost`, mirrored the other way round). The two comparisons differ by exactly the *other* side's drain charge, which is `>= 0` and only ever makes merge dearer, so the bare comparison declines a strict subset of what the full one would. No latency helper needed exporting.

# How to validate

**The shape the ticket was filed on.** Reproduced before and after, exactly as the ticket measured. Two small primary-key tables and one over 1,000 rows, each scanned in full first so its exact size is recorded (the prereq `exact-row-counts-of-small-tables-are-recorded` is what makes a small table's size exact at all; without it both small tables plan at the 1,000-row default and this join never reaches the gate with separable costs):

```sql
create table Boundary (entity_id integer primary key);   -- 5 rows
create table CutLimit (entity_id integer primary key);   -- 3 rows
create table Entity (id integer primary key, component_id integer);   -- 1506 rows

select B.entity_id, E.component_id
from Boundary B
  join CutLimit F on F.entity_id = B.entity_id
  join Entity E on E.id = B.entity_id
```

Before: `MERGEJOIN` over `INDEXSCAN Entity` — 3 result rows, 1,506 `Entity` rows read. After: `JOIN` over (`MERGEJOIN` of the two small tables, `INDEXSEEK Entity USING primary`) — the same 3 rows, 3 seeks. The small-table merge survives, which is the point: declining the large join must not cost the recognition this rule exists for.

**Test added** — one, in `packages/quereus/test/optimizer/monotonic-merge-join.spec.ts`, describe block `cost gate vs a per-outer-row seek`:

- `seeks the large side instead of merging it` — pins the plan shape for the three-table primary-key join above: an `INDEXSEEK` on `Entity`, no `INDEXSCAN` of `Entity`, exactly one `MERGEJOIN` (the small-table join), and the three expected result rows. It is the reproduction of the ticket's measured defect at the layer that reproduces it (plan shape through `query_plan()`), and it pins the recognition the fix must not lose in the same assertion set.

No other test added. The helper move is a pure relocation with no branching of its own, and the gate's other three rivals were already covered by this file's existing tests, which stay green.

**Commands run, both clean:**

- `yarn workspace @quereus/quereus run test` — 11,316 passing, 23 pending, no failures. (Log: `tickets/.logs/3-monotonic-merge-join.test.log`.)
- `yarn workspace @quereus/quereus run lint` — exit 0.

# Where to look hard

- **Termination.** The ticket's argument is that a declined join is rebuilt by `ruleJoinPhysicalSelection` as a `JoinNode` whose inner side seeks on the outer side's columns, and that this rule's existing sibling-reference guard declines it on the next visit. Observed holding on the shape above (the plan converges, and the full suite's plan-shape tests are green), but the argument was taken from the ticket rather than re-derived from the rule-application loop. Worth a second read if you know that loop well.
- **Conservative-direction claim.** The gate's `mergeC` is `mergeJoinCost(leftRows, rightRows, false, false)` — no sort charge — where `ruleJoinPhysicalSelection` may price merge *with* sorts, or not at all (it needs every pair `collationsMatch`, where this rule needs only the driving pair to match). Both differences make merge dearer there, so the decline stays a subset either way; the comment at the gate argues only the drain-charge half of that explicitly. If you think the sort-charge half deserves to be written down too, that is a comment edit, not a code one.
- **Extra module probes.** The gate now runs `tryIndexNestedLoop` on joins where nothing probed `getBestAccessPlan` before — one or two probes per join this rule qualifies, and two rounds for a join it declines (once here, once in the other rule). Parked as a tripwire by extending the existing `NOTE:` in `index-nested-loop.ts`'s module header, which already names the memoization fix and its revisit condition (a third-party module with an expensive planner showing up in optimization profiles). Not measured as a cost on either shipped module; both answer from in-memory catalog state.
- **Scope held.** No registration order changed, nothing widened in what the rule recognises (the `Out of scope (TODO)` list is untouched), and the merge-join emitter was not touched.
