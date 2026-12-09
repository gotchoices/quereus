description: One of the two rules that choose how a join runs compares only three ways of doing it and never considers looking each row up by key, so it can commit a join to scanning a large table from end to end when three key lookups would have answered it. Teach it to step aside when a lookup is cheaper.
prereq: exact-row-counts-of-small-tables-are-recorded
architecture: docs/optimizer-joins.md#physical-join-algorithm-selection
files:
  - packages/quereus/src/planner/rules/join/rule-monotonic-merge-join.ts   # ~l.133-154: the cost gate prices merge, hash and a plain nested loop; its own `NOTE:` predicts this failure and names the fix
  - packages/quereus/src/planner/rules/join/index-nested-loop.ts   # `tryIndexNestedLoop` (l.671) builds and prices the candidate; `IndexNestedLoopCandidate.cost` is documented as comparable with the nested-loop/hash/merge figures
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts   # the rule that does price index-NL, in both orientations; `mirrorEquiPairs` and `mayMirrorIndexNestedLoop` are private here today
  - packages/quereus/src/planner/optimizer.ts   # ~l.1002-1047: `monotonic-merge-join` is registered before `join-physical-selection` for PlanNodeType.Join in PostOptimization, which is why nothing re-prices the join afterwards
  - packages/quereus/test/optimizer/monotonic-merge-join.spec.ts   # home for the new test
  - docs/optimizer-joins.md   # § Physical Join Algorithm Selection, and the side-row-counts paragraph (~l.181) which mentions this rule's cost gate
  - docs/optimizer-rules.md   # l.39: the `ruleMonotonicMergeJoin` bullet describes what it defers on
repro: verified
----

# What happens

Two rules can turn a logical join into a physical one, both in the PostOptimization pass, both anchored on `PlanNodeType.Join`:

- `rule-monotonic-merge-join`, registered **first**. It recognises a streaming merge whenever both sides advertise `monotonicOn` on an equi-pair attribute, and gates on cost: `if (Math.min(hashC, nlC) < mergeC) return null;`.
- `rule-join-physical-selection`, registered after it. It prices seven candidates — nested loop, hash, merge, and an index-nested-loop (one key seek per outer row) in serial and batched form, un-mirrored and mirrored — and picks the cheapest.

Once the first rule rewrites the node into a `MergeJoinNode`, the second no-ops on it (it requires a logical `JoinNode`). So on any join the monotonic rule accepts, the per-outer-row seek is never priced at all. The rule's own `NOTE:` says so, and names the two acceptable fixes:

> NOTE: index-nested-loop is not among the rivals, so when both sides are monotonic on the key this rule can pre-empt a cheaper per-row seek into an indexed inner. Fine while `monotonicOn` is rare (the memory module advertises it only for a named-index walk); revisit if this rule starts winning over seekable inners — price index-NL here or defer to that rule.

That revisit condition has tripped: the shape below is a primary-key join, where both sides advertise `monotonicOn` through an ordinary primary-key index scan.

## Measured (current tree, memory module)

```sql
create table Boundary (entity_id integer primary key);   -- 5 rows
create table CutLimit (entity_id integer primary key);   -- 3 rows
create table Entity (id integer primary key, component_id integer);   -- 1506 rows

select B.entity_id, E.component_id
from Boundary B
  join CutLimit F on F.entity_id = B.entity_id
  join Entity E on E.id = B.entity_id
```

With all three sizes known exactly, the statement returns 3 rows and reads **1,506** `Entity` rows. The logs show the two rules disagreeing about the same decision:

```
optimizer:rule:join-physical-selection  Selecting merge join (nl=4.5, hash=4.4, merge=2.4, index-nl=5.4, ...) for 3 x 5 rows
optimizer:rule:monotonic-merge-join     Selecting monotonic merge-join on equi-pair 28=30 (merge=452.7, hash=604.8, nl=454.8)
```

The first line is the small inner join; the second is the outer join against `Entity`, where no index-NL figure appears because the rule does not compute one. `rule-join-physical-selection` never logs a decision for that join — the monotonic rule has already replaced it.

With the monotonic rule temporarily stubbed out (a one-line early `return null`, reverted), the same statement plans and runs as:

```
optimizer:rule:join-physical-selection  Selecting index-nested-loop join (cost=5.4) for 3 outer rows
...
JOIN rows=1 | INNER JOIN ON condition
  MERGEJOIN rows=3 | INNER MERGE JOIN on [29=28]
  INDEXSEEK rows=1 | INDEX SEEK Entity USING primary
```

— the same 3 result rows, with `IndexSeek(Entity)` 3 instead of `IndexScan(Entity)` 1,506.

(How a join to a small table comes to know those sizes at all is the prereq ticket, `exact-row-counts-of-small-tables-are-recorded`. Without it the two small tables plan at the 1,000-row default, the inner join is estimated at 100,000 rows, and this join reaches `rule-join-physical-selection` — which then picks merge on numbers that are wrong rather than on a missing candidate. Both tickets are needed for the shape to plan well.)

# The change

Add the index-nested-loop candidates to the existing cost gate and **decline** when one of them is cheaper than the merge, leaving the join to `rule-join-physical-selection`.

Declining rather than building the node here is deliberate, and is what the existing gate already does for hash and nested loop: the other rule offers four index-NL variants (two orientations × serial/batched), builds the node, and keeps the price and the plan derived from one construction. Restating any of that here would be a second cost model for the same decision.

**Why comparing bare costs is sound.** `rule-join-physical-selection` adds a drain charge to each total — `indexNLCost = cand.cost + leftReadCost`, `mergeTotal = mergeC + leftReadCost + rightReadCost`, where a drain charge is 0 for every in-process module. So the comparison this rule should make, `cand.cost < mergeC`, differs from the full one by exactly `rightReadCost ≥ 0`, which only ever makes the merge dearer. Declining on the bare comparison therefore declines a strict subset of what the full comparison would — conservative in the safe direction, and no latency helper needs exporting. Say this where the gate is written; the next reader will otherwise wonder whether the two rules are comparing the same thing.

**Both orientations.** Build the un-mirrored candidate (seek the right, drive from the left) with `tryIndexNestedLoop(joinType, node.left, node.right, extracted.equiPairs, leftRows, context)` — the same arguments `rule-join-physical-selection` passes, so the candidate is identical to the one it will build after we decline — and, for a plain inner join, the mirror with the sides and pairs exchanged and `rightRows` as the outer count. Pass **all** extracted pairs, not the single driving pair: that is what the other rule prices, and a candidate built from a different pair set would not be the one that gets built.

`mirrorEquiPairs` and `mayMirrorIndexNestedLoop` are private to `rule-join-physical-selection.ts` today. Move them to `rules/join/index-nested-loop.ts`, next to `tryIndexNestedLoop` — that file is already the shared home for index-NL candidate construction — and import them in both rules, rather than duplicating either one.

**Termination is not at risk.** The declined join is rebuilt by `rule-join-physical-selection` as a `JoinNode` whose inner side seeks on the outer side's columns; on the next visit this rule's existing sibling-reference guard declines it (`Declining: a join side reads its sibling's columns; nested-loop driver required`), which is observable in the logs of the empty-table case today. No loop.

# Scope notes

- Do not remove or reorder the rule registrations. The ordering comment in `optimizer.ts` ("Monotonic-aware merge-join recognition runs first so it can recognise cases where both sides advertise MonotonicOn but `physical.ordering` does not match positionally") is still the reason the rule runs first, and swapping the two would lose the recognition this rule exists for.
- Do not widen what the rule recognises (composite monotonic prefixes, DESC pairs); its `Out of scope (TODO)` list stays as it is.
- Do not touch the merge-join emitter; `merge-join-streams-its-right-input` owns that, and it reduces what a wrong choice here costs without making the choice right.

# TODO

- Move `mirrorEquiPairs` and `mayMirrorIndexNestedLoop` from `rule-join-physical-selection.ts` to `rules/join/index-nested-loop.ts`, exported, and import them in both rules. No behaviour change in that move.
- In `rule-monotonic-merge-join.ts`, build the un-mirrored index-NL candidate and (for `inner`, under `mayMirrorIndexNestedLoop`) the mirrored one, and fold their costs into the existing gate so the rule declines when `Math.min(hashC, nlC, indexNLC, mirroredNLC) < mergeC`. Include the figures in both log messages, as the existing ones do.
- Replace the rule's `NOTE:` about index-NL not being among the rivals with the conservative-comparison argument above (the tripwire has fired; the note should now describe what the code does).
- Update `docs/optimizer-rules.md` l.39 (`ruleMonotonicMergeJoin` — what it defers on) and the `docs/optimizer-joins.md` side-row-counts paragraph if it still describes the gate's candidate set.
- Add one test in `packages/quereus/test/optimizer/monotonic-merge-join.spec.ts`: the three-table primary-key shape above (two small tables, one over 1,000 rows), scanned once each so their sizes are known, asserting the plan holds an `IndexSeek` on the large table and no `IndexScan` of it, and that the result rows are right. Assert the plan shape, and keep the existing tests in that file green — they pin the recognition this rule must not lose.
- Run `yarn workspace @quereus/quereus run test` and `yarn workspace @quereus/quereus run lint`.
