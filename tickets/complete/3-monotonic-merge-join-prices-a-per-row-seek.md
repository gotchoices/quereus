description: The rule that recognises a streaming merge join now also prices looking each row up by key, and steps aside when that is cheaper — so a key join to a small table no longer commits to reading a large table end to end.
architecture: docs/optimizer-joins.md#physical-join-algorithm-selection
files:
  - packages/quereus/src/planner/rules/join/rule-monotonic-merge-join.ts   # the cost gate: index-NL rivals added, now a two-stage gate, with the conservative-comparison argument and its two recorded coarsenesses
  - packages/quereus/src/planner/rules/join/index-nested-loop.ts   # `mirrorEquiPairs` / `mayMirrorIndexNestedLoop` moved here and exported; module-header probe tripwire updated for the second caller
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts   # the two helpers removed; now imported from index-nested-loop.ts
  - packages/quereus/test/optimizer/monotonic-merge-join.spec.ts   # `cost gate vs a per-outer-row seek` describe block
  - docs/optimizer-joins.md   # "Two rules can convert one join" paragraph in § Physical Join Algorithm Selection
  - docs/optimizer-rules.md   # `ruleMonotonicMergeJoin` bullet: the gate's candidate set, the probe ordering, and the deferral
----

# What landed

`ruleMonotonicMergeJoin` runs before `ruleJoinPhysicalSelection` on the same node type, and once it mints a `MergeJoinNode` the second rule no-ops (it requires a logical `JoinNode`). Its cost gate priced only merge, hash and a plain nested loop, so a per-outer-row index seek was never considered on any join it accepted. The gate now also builds and prices the index-nested-loop candidate in both orientations and **declines** when one is cheaper, leaving the join for `ruleJoinPhysicalSelection` to build and re-price among its full seven candidates.

From `ticket(implement): monotonic-merge-join-prices-a-per-row-seek`:

- **Helper move, no behaviour change.** `mirrorEquiPairs` and `mayMirrorIndexNestedLoop` moved from `rule-join-physical-selection.ts` to `rules/join/index-nested-loop.ts`, exported, imported by both rules.
- **The gate.** Builds each index-NL candidate with exactly the arguments `ruleJoinPhysicalSelection` passes — all extracted pairs, not the single driving one, and `leftRows` / `rightRows` as the respective outer counts — so each candidate priced here is the one that rule will build. Absent candidates cost `Infinity`. Declines when any rival beats `mergeC`.
- **The tripwire that fired.** The rule's `NOTE:` predicting exactly this failure is gone, replaced by the argument for what the code now does: the gate compares bare candidate costs where `ruleJoinPhysicalSelection` compares drain-charged totals, and the difference is the other side's drain charge, which only ever makes merge dearer.

In the review pass (below): the gate became two-stage — hash and plain nested loop, which price from row counts alone, are settled before the index-NL rivals, each of which costs the inner module an access-plan probe.

# Verification

- `yarn workspace @quereus/quereus run lint` — exit 0.
- `yarn workspace @quereus/quereus run test` — 11,316 passing, 23 pending, 0 failing.
- `yarn test` (every workspace from the repo root) — all suites passing, 0 failing; notably `@quereus/store` (2,027) and `@quereus/isolation` (475), the two packages outside `packages/quereus` that assert plan shapes and the only ones backed by a latency-declaring storage preset.
- **The new test genuinely reproduces the defect.** Verified by narrowing the gate's comparison back to `Math.min(hashC, nlC)` and re-running it: `seeks the large side instead of merging it` fails with `MERGEJOIN … | MERGEJOIN … | INDEXSCAN Entity` — two merge joins and a full scan of the 1,506-row table — and passes with the gate intact. The edit was reverted; the tree is the implement commit plus the review changes below.

# Review findings

Read the implement diff before the handoff summary, as the stage asks. The three claims the handoff flagged as worth a second read were each re-derived from the code rather than taken from the ticket.

**Re-derived and confirmed — no change needed**

- **Termination.** Confirmed from the rule-application loop in `planner/framework/pass.ts`, not from the ticket. `applyPassRules` marks an *applied* rule on the old node id and inherits that set onto the rewrite (`inheritVisitedRules`), so `ruleJoinPhysicalSelection` is never re-offered its own output — but *declines* are deliberately not inherited, so `ruleMonotonicMergeJoin` does get a fresh look at the rebuilt `JoinNode`. It declines there on the sibling-reference guard, in both orientations: the un-mirrored rebuild's inner seeks on left-side columns, and the mirrored rebuild's new right (the rebuilt old left) seeks on its new left's columns. The batched and hash/merge outcomes are not `JoinNode`s at all, so the rule declines on `instanceof`. If `ruleJoinPhysicalSelection` itself declines, the node is unchanged and the fixpoint loop terminates. `maxRulesFired` remains the backstop.
- **The conservative-direction claim, for the arms the comment actually argues.** For index-NL the full comparison is `cand.cost + leftReadCost < mergeC' + leftReadCost + rightReadCost`, i.e. `cand.cost < mergeC' + rightReadCost`, where the gate tests `cand.cost < mergeC` and `mergeC' >= mergeC` (sort charges) — strictly stronger, so the gate declines a subset. The mirror works out the same way with the sides exchanged. Hash is exact: both `hashTotal` and `mergeTotal` carry `leftReadCost + rightReadCost`, so the bare comparison is equivalent up to the same sort charge. The handoff's suggestion that the sort-charge half deserves writing down is folded into the comment's derivation rather than added as a separate paragraph.
- **`mergeC` priced with `mergeJoinCost(…, false, false)`.** Correct, and not a looseness: this rule's premise is that both sides are already monotonic on the key, so the merge it would build charges no sort. The figure is the real price of *this rule's* merge, which is what a decline is weighed against.
- **`tryIndexNestedLoop` is safe to call speculatively.** It reads: `probeModule` only calls the module's `getBestAccessPlan` and validates the answer, and nothing in the candidate path mutates `OptContext`, the plan tree, or module state. Discarded candidates leak nothing — the nodes it builds carry the leaf's existing attribute ids, so no id is allocated and thrown away.
- **Interaction with `ruleKeySetSeek`'s merge anchor.** The common `where pk in (select …)` shape puts the large target on the semi join's left (outer) side, so the index-NL rival would cost one seek into the small key source per target row and loses to merge — the merge semi join that `key-set-seek-merge` is anchored on still forms. Confirmed by the full suite rather than only by argument.

**Fixed in this pass**

- **The gate probed the inner module even when hash or nested loop had already won** (`rule-monotonic-merge-join.ts`). The rivals were all priced, then compared in one `Math.min`, so every join this rule qualifies paid one or two `getBestAccessPlan` probes — including the joins where a row-count-only rival already settled the verdict. Split into two stages: hash and plain nested loop first, then the index-NL rivals only if those have not declined. Pure short-circuit, same verdict in every case; it removes the probes from the case the implementer's own module-header tripwire was parked for. The two decline log lines now say which stage declined.
- **Ambiguous referents in the new `docs/optimizer-joins.md` paragraph.** "Its cost gate therefore has to price the same rivals this rule does" used *Its* for `ruleMonotonicMergeJoin` and *this rule* for `ruleJoinPhysicalSelection` in one sentence, and then *this rule* for the other one two sentences later. Both rules are now named where they are meant. The paragraph and the `docs/optimizer-rules.md` bullet also pick up the probe ordering and the two coarsenesses below.
- **Docs re-read against the change, not assumed.** `docs/optimizer-joins.md` § Physical Join Algorithm Selection and the `ruleMonotonicMergeJoin` / `ruleJoinPhysicalSelection` bullets in `docs/optimizer-rules.md` are the files that own this behaviour and were both touched; `docs/optimizer-streaming.md`, `docs/window-functions.md` and `docs/module-authoring.md` mention the rule only as a `monotonicOn` consumer, which is unchanged. `docs/optimizer.md`'s one-line summary of the `IN (SELECT …)` route ("a decorrelated semi join whose both sides are monotonic on the join key becomes a merge semi join") was already an informal summary that omitted the pre-existing hash/nested-loop gate, and the shape it describes is the one shown above to be unaffected — left as it stands rather than hedged. `docs/progressive-optimizer.md` § 3.8 budgets per-row and per-scan runtime overhead, not optimizer probe counts, so the second probe site does not belong there.

**Recorded as tripwires, not tickets**

Both are conditional, both cost at most an optimization, and neither can change a row. They are a `NOTE:` at the gate in `rule-monotonic-merge-join.ts`, summarised in both docs files:

- **The gate's plain-nested-loop arm is not conservative in the direction the rest of the comment argues.** `ruleJoinPhysicalSelection` charges the plain nested loop `nestedLoopInnerLatency` — up to one inner drain per *outer* row — where the gate's `nlC` is charged nothing. So where the inner declares a per-row latency and re-opens per outer row, `nlC < mergeC` can decline a streaming merge that the full comparison would have kept. Pre-dates the index-NL rivals (the gate compared bare `nlC` before this ticket) and is inert on the memory module, which reports zero for both latency hints. Revisit if a store-backed merge join shows up as a plan regression.
- **The two batched index-NL variants are not priced in the gate.** A batched candidate is never dearer than its serial counterpart, so the gate can keep a merge that `ruleJoinPhysicalSelection` would have batched — the opposite direction from the arm above, and the safe one. Dormant on everything shipped: `tryBatchedIndexNestedLoop` skips a zero per-seek latency (the memory module) and `toBatchedOuter` declines below 25 ms (both in-tree store presets).

**Tests**

The one test the implementer added is the reproduction of the measured defect at the layer that reproduces it, and it was confirmed to fail without the fix (above). It pins both halves of the contract in one assertion set — an `INDEXSEEK` on the large table with no `INDEXSCAN` of it, *and* exactly one `MERGEJOIN`, so declining the large join cannot silently cost the recognition this rule exists for. Kept as written, nothing cut. No test added in review: every finding above is either confirmed-correct, a comment or docs edit, or a conditional concern with no reachable behaviour to pin; the short-circuit is verdict-preserving by construction and is covered by the existing gate tests in the same file.

**Checked and clean**

- Error paths: every new call site handles a null candidate (`Infinity`), and `tryIndexNestedLoop` declines by returning null throughout — no exception path added, nothing swallowed.
- Resource cleanup: the gate allocates no iterators, cursors or subscriptions; discarded candidates are plain plan nodes.
- Type safety: no `any`, no non-null assertion added in the gate; the type-only `JoinNode` import the moved helper needs is correct, and `rule-join-physical-selection.ts` still uses every import it kept (`yarn lint` type-checks the spec call sites too and is clean).
- Source hygiene: `wc -l` reads 215 lines for `rule-monotonic-merge-join.ts` and 797 for `index-nested-loop.ts` — neither near a split. The gate's comments say why the comparison is sound and where it is coarse, which is what the code cannot say; no statement is narrated.
- DRY: the helper move retires the duplication rather than creating it. The one remaining repeat is the `relativeRows(side, defaultRowEstimate)` one-liner, which `rule-join-physical-selection.ts` wraps as a private `sideRows` — deliberately not exported, and the gate's comment already states that both rules must read the same default.
