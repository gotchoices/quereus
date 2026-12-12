description: A query that selected every column from two or more joined tables could return the columns in the wrong order, and an insert built from such a query wrote values into the wrong columns. Every optimizer step that swaps which table is read first now puts the columns back in the order the query wrote them.
architecture: docs/invariants.md
files:
  - packages/quereus/src/planner/util/attr-order.ts                                 # NEW — the shared `restoreOutputOrder` helper; carries the cost NOTE and the pass-framework NOTE
  - packages/quereus/src/planner/rules/aggregate/rule-groupby-fd-simplification.ts  # local copy deleted; re-pointed at the shared helper
  - packages/quereus/src/planner/rules/join/rule-join-greedy-commute.ts             # capped site 1
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts         # capped sites 2-4; `preserveAttrs` hoisted
  - packages/quereus/src/planner/rules/join/rule-quickpick-enumeration.ts           # capped site 5
  - packages/quereus/test/optimizer/join-reorder-column-order.spec.ts               # NEW — the guard test (6 cases)
  - packages/quereus/test/optimizer/join-order-row-estimates.spec.ts                # commute expectation expects the cap and asserts the restored order
  - packages/quereus/test/fuzz.spec.ts                                              # determinism property compares multisets
  - docs/invariants.md                                                              # OPT-065
  - docs/optimizer.md                                                               # § Attribute ID Preservation — OPT-065's exposition
  - docs/optimizer-joins.md                                                         # commute, hash side selection, mirrored index-NL
  - docs/optimizer-rules.md, docs/quickpick-design.md                               # the cap at the two remaining sites
----

# Join reordering no longer permutes a `select *`'s result columns

## What was wrong

A `JoinNode`'s output attributes are strictly `left ++ right`, so exchanging a join's two children moves every column's *position* while keeping its attribute id. Five optimizer sites exchange join inputs. Attribute identity survived all five, so every id-bound `ColumnReferenceNode` always read the right value — but three consumers bind by position: a bare `select *`'s result columns (the builder elides the identity projection, so the join *is* the output relation), `insert ... select` (positional source→target mapping), and set-operation branches. The values were right; the columns they arrived in were not, and through `insert ... select` that wrote them into the wrong columns.

## What was built

Each permuting site caps its rewrite with one shared helper, `restoreOutputOrder` in `planner/util/attr-order.ts`: it returns the rewritten node bare when the order already matches, and otherwise wraps it in a `ProjectNode` of bare column references re-emitting each original attribute id at its new source index. The helper was promoted out of `rule-groupby-fd-simplification.ts` (whose local copy is deleted) and generalized from `AggregateNode` to `RelationalPlanNode`; it no longer takes the new attribute list, because the rewritten node's own `getAttributes()` is authoritative at every caller. It raises `StatusCode.INTERNAL` when an original attribute id is absent from the rewritten node — that means the rewrite changed the attribute *set*, not just its order, where the old `.get(id)!` would have emitted an `undefined` column index.

Capped sites: the greedy commute's swapped join; `rebuildWithMirroredNL`; the `index-nl-mirrored-batched` win; the `BloomJoinNode` (against `preserveAttrs` — unpermuted — while `hashAttrs` stays permuted, because a physical join's advertised order *is* its emitted row layout); and QuickPick's `bestPlan`. Merge join is untouched; it never swaps its sides.

`OPT-065` is the new invariant. Its exposition — which rewrites need the cap, why the restoration goes above a physical node, and what capping costs inside a pass — lives in `docs/optimizer.md` § Attribute ID Preservation, the entry's `doc:` target.

## Tests

`test/optimizer/join-reorder-column-order.spec.ts`, 6 cases, each confirmed to fail without the fix: a commuted `cross join`; a mirrored index-NL; a hash build/probe swap; a three-table spine; a set operation whose two branches disagree about which join commuted; and `insert ... select *`. Every shape runs four times, because the row-count estimates that decide a swap are cold on a fresh database's first plan — a single execution passes with the defect present.

`test/optimizer/join-order-row-estimates.spec.ts`'s commute expectation now reaches the join through the cap and asserts both halves of the point: the join advertises the swapped id order, the cap republishes the original. `test/fuzz.spec.ts`'s determinism property compares the two runs as multisets, since a query without `order by` has no specified row *sequence* and warm statistics can flip the plan between executions; the key-order sensitivity of `JSON.stringify` per row, which is what caught this bug, is retained.

## Review findings

Read the `ticket(implement): bug-join-reordering-permutes-select-star-columns` diff first — source, tests, then docs — before the handoff summary.

### Checked and sound

- **The cap's interaction with the pass framework.** `applyPassRules` dispatches on `nodeType` and neither traversal re-offers rules to a rewrite's own children, so returning a `Project` where a rule used to return a `Join` changes which rules see the result. Worked through all five sites against the registration order in `planner/optimizer.ts`: the Structural pass is top-down, so the commute cap's child is re-visited and loses nothing (`fold-join-empty`, `semi-join-pushdown` and the rest still fire); no Join-anchored rule follows QuickPick in the Physical pass; and in PostOptimization `key-set-seek` is semi-join-only while the hash swap is inner-only, `mutating-subquery-cache` needs a side effect that `mayMirrorIndexNestedLoop` already excludes, and `nested-loop-right-cache` declines a mirrored join's correlated right side. One live loss remains, parked as a tripwire below.
- **No oscillation.** The commute's strict `<` and its singleton arm are both false on the swapped join, so re-offering the rule on the cap's child converges — which the top-down Structural pass does do.
- **The generalization against the rule it was promoted from.** `AggregateNode.buildAttributes` returns `preserveAttributeIds` verbatim, so reading `rewritten.getAttributes()` is identical to the deleted copy's explicit `newAttrs`. The FD simplification's `newAttrs` is a permutation of `aggAttrs` — same ids, same length — so the new length guard and the `INTERNAL` throw are unreachable there; the guard is a strict improvement, since the old prefix-only `every` would have returned a *shorter* relation bare.
- **The `INTERNAL` throw's reachability at the other four callers.** It fires only when the rewrite changed the attribute set. The commute and the two mirrors rebuild from the same children; QuickPick's reordered spine reuses the leaf relations verbatim, and the only ids a join publishes that no leaf carries are `exists … as` flags, which the parser rejects on inner/cross. So the throw is a backstop, not a path.
- **`ProjectNode` as the cap.** `computePhysical` projects the source's ordering, `monotonicOn`, keys and FDs through the column map, so nothing load-bearing is dropped. At runtime `buildColumnReferenceSpec` resolves by `attributeId` alone — the `columnIndex` the helper computes is planner-only metadata (`query-rewrite-matcher`'s `baseCol`), which is why the cap costs a row copy and no rebinding.
- **The three positional consumers, by execution rather than by reading.** A bare `select *`, `insert ... select` and a set operation were each run with the cap short-circuited to an identity function and again with it in place.

### Fixed in this pass

- **`docs/optimizer-joins.md` still asserted the premise this bug disproved.** The mirrored index-NL section read "result **column** order does not [change], including for `SELECT *`, whose star expands to explicit projections at build time — long before physical selection sees the join." That is the false belief the bug came from: a bare `select *` has no projection at all. Rewritten to say which shapes keep a real projection (`using`, an explicit select list) and which rely on the cap, and to point at the guard spec. The implement pass corrected the same claim where it appeared in two test files but not in the authoritative joins doc.
- **`yarn docs:check` was red at HEAD.** `docs/invariants.md` was 11,986 words before the implement commit and 12,252 after, over the 12,000-word cap that `yarn check` enforces; the implement pass ran lint, typecheck and tests but not `docs:check`. Brought green (now exactly 12,000) by the two items below plus cutting the register's preamble to a pointer at `docs/doc-conventions.md` § The invariant register, which already specified the entry grammar, the ID ordering, the back-link slug form and what the checker verifies. This is the failure mode `tickets/blocked/invariant-register-outgrows-word-cap.md` was filed for; see the arm below.
- **OPT-065 was 266 words against the register's own 120-word limit**, and the surplus was exposition the register explicitly excludes ("rationale wearing an invariant's clothes"). Trimmed to 120; which sites need the cap, the physical-layout reason, and the pass-dispatch consequence moved to `docs/optimizer.md` § Attribute ID Preservation.
- **OPT-065 was filed between OPT-012 and OPT-014.** The register states "IDs ascend within an area and gaps are expected", and every other one of its OPT entries obeys that. Moved to the end of the OPT area, after OPT-064.
- **Four more docs described a capped site without the cap:** `docs/optimizer-joins.md` (the commute and the hash side-selection bullets), `docs/optimizer-rules.md` (the mirror), `docs/quickpick-design.md` (the replacement step), and `docs/optimizer.md`, which OPT-065 names as its `doc:` target but which spoke only of attribute identity.

### Test added

One case, `aligns a set-operation branch whose join commutes with one whose does not`. Set operations are the third consumer OPT-065 names and the one with its own runtime path — `emitSetOperation` yields each branch's rows verbatim, so branches align by column position — and it had no test. Branch 1 projects `b2 + 0`, which the builder cannot elide, so it publishes the written order whatever its join does; branch 2 is a bare `select *` over the same commuting join. Confirmed the pre-fix behaviour by short-circuiting `restoreOutputOrder`: 40 of the 80 rows come back as `{b1: 7, b2: 10, s1: <big.b1>, s2: <big.b2>}` — the small table's values under the big table's column names. That is a wrong-**value** signature, not the reordered-column one the other five cases pin, which is what earns it a case of its own.

No test was cut. The five original cases each pin a distinct permuting site or a distinct positional consumer; the weakest is the three-table spine, which the handoff is already honest about (it does not assert which rule fired), but it is the only shape that stacks two caps and the only one with three relations, so it pays for itself.

### Tripwires parked

- **`packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts`**, at the hash cap, and on `restoreOutputOrder` in `attr-order.ts`: a swapped hash join is handed back as a `Project`, so `eager-prefetch-probe` — registered later in the same PostOptimization pass and anchored on `HashJoin` — never sees it and the probe side goes unwrapped. Inert on every local plan (that rule needs a declared network-scale first-row latency, which no in-tree module reports), so it is left as is with the condition that would make it matter. It is the same hazard already recorded on `key-set-seek` in `planner/optimizer.ts`, which is why the general shape is stated once on the helper. Also summarized in `docs/optimizer.md` and in OPT-065.
- **Same NOTE on `restoreOutputOrder`**, second half: the cap *is* a `Project` over the rewritten node, so Project-anchored rules in the same pass now match a shape they could not reach before — for a bare `select *` there was no Project above the join at all. `fanout-lookup-join`, `join-elimination` and the materialized-view join-subsumption arm are the reachable ones; all three rebuild the anchor Project over their replacement, so the restoration survives. Read and confirmed rather than assumed, and recorded so the next reader does not have to repeat it.

### Arms appended to existing tickets

- **`tickets/backlog/bug-join-order-depends-on-wall-clock.md`** — while confirming the QuickPick cap, found that `extractJoinGraph` records only conjuncts that are `=` between two bare column references in two different relations, and the two plan builders then build the replacement's conditions solely from that set. Every other conjunct is dropped: `on a.k = b.k and a.v > b.v` loses the `>` and returns extra rows, and `on a.x = b.y + 1` records nothing for the pair and joins it as a cross product. Wrong rows, not a worse plan — dormant only because the rule's 10%-cheaper gate never opens, which means whoever fixes the gate must fix the extraction in the same change. Filed as an arm, not a ticket: the site-claim grep found that ticket already claiming this rule, and it already carries one arm at the same site.
- **`tickets/blocked/invariant-register-outgrows-word-cap.md`** — dated update recording that the register went red a second time, this time with the invariant shipped and the check not run, plus how it was brought back and the fact that the register now sits at exactly 12,000 words with zero room. Option 4 in that ticket ("keep it under the cap by pruning or tightening") has now been exercised twice and there is no duplicated prose left to reclaim, so the next invariant in any area fails `yarn check`. Nine invariants are now held back there for lack of room. It stays in `blocked/`; the decision is the human's.

### Gaps left open

- **The QuickPick cap is still covered by construction and typecheck only.** Independently reproduced the handoff's finding that the rule never replaces a plan, and established why: per the existing arm, the tour loop evaluates two distinct plans, and the `bestCost < baselineCost * 0.9` gate declines on every shape tried. Not pursued further — tuning the gate in a test would pin the gate, not the contract.
- **The `index-nl-mirrored-batched` cap still has no test.** Probed five module/latency combinations over a 200x3 inner join (`PerRowLatencyMemoryModule` and `HighLatencyMemoryModule` on either side, with and without `analyze`) and never reached a `FanOutLookupJoin`: with statistics the greedy commute fixes the orientation before physical selection sees it and the un-mirrored index-NL wins; without them both sides are primary-key-ordered and merge join wins. Closing this needs a shape with a non-primary-key join key, an index on it, a declared per-seek latency, and an estimate asymmetry the commute declines — a fixture, not a tweak. The cap's form is byte-identical to the serial mirror's, which is the only reason it is left.
- **The accepted row-copy cost is still unmeasured.** One extra row copy per emitted row on a commuted or mirrored join, carried as a `NOTE:` on the helper with a collapse-if-it-profiles condition. The claim is structural, not profiled.

## Validation

- `yarn lint` (all workspaces) and `yarn typecheck` (all workspaces): clean.
- `yarn docs:check`: green — it was red at HEAD.
- `yarn test` from the repo root: green, 12m51s, exit 0, zero `failing` lines in any workspace. `packages/quereus` reported 11385 passing, 23 pending — including all of `test/plan/` and `test/optimizer/`, so the extra `ProjectNode`s caused no golden plan-shape churn.
- Nothing persisted changes: no determinism-edition bump, byte-format vector, golden fixture or migration.
