description: A query that selected every column from two or more joined tables could return the columns in the wrong order, and an insert built from such a query wrote values into the wrong columns. Every optimizer step that swaps which table is read first now puts the columns back in the order the query wrote them.
architecture: docs/invariants.md
files:
  - packages/quereus/src/planner/util/attr-order.ts                                 # NEW — the shared `restoreOutputOrder` helper, with the accepted-cost NOTE
  - packages/quereus/src/planner/rules/aggregate/rule-groupby-fd-simplification.ts  # local copy deleted; re-pointed at the shared helper
  - packages/quereus/src/planner/rules/join/rule-join-greedy-commute.ts             # capped site 1; safety comment corrected
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts         # capped sites 2-4; `preserveAttrs` hoisted; "Order is harmless" comment replaced
  - packages/quereus/src/planner/rules/join/rule-quickpick-enumeration.ts           # capped site 5
  - packages/quereus/test/optimizer/join-reorder-column-order.spec.ts               # NEW — the guard test (5 cases)
  - packages/quereus/test/optimizer/join-order-row-estimates.spec.ts                # commute expectation now expects the cap and asserts the restored order
  - packages/quereus/test/property-planner.spec.ts                                  # "not plan-observable" note corrected
  - packages/quereus/test/fuzz.spec.ts                                              # determinism property now compares multisets
  - docs/invariants.md                                                              # OPT-065 added before OPT-014
difficulty: medium
----

# What landed

`JoinNode` output attributes are strictly `left ++ right`, so exchanging a join's two children moves every column's *position* while keeping its attribute id. Five optimizer sites exchange join inputs. Attribute identity survived all five (so id-bound `ColumnReferenceNode`s always read the right value), but three consumers bind by position — a bare `select *`'s result columns (the builder elides the identity projection, so the join *is* the output relation), `insert ... select` (positional source→target mapping), and set-operation branches.

Each permuting site now caps its rewrite with one shared helper, `restoreOutputOrder` in `planner/util/attr-order.ts`: it returns the rewritten node bare when the order already matches, and otherwise wraps it in a `ProjectNode` of bare column references re-emitting each original attribute id at its new source index. The helper was promoted out of `rule-groupby-fd-simplification.ts` (whose local copy is deleted) and generalized from `AggregateNode` to `RelationalPlanNode`; it no longer takes the new attribute list, because the rewritten node's own `getAttributes()` is authoritative at every caller. It raises `StatusCode.INTERNAL` when an original attribute id is absent from the rewritten node — that means the rewrite changed the attribute *set*, not just its order, and the old `.get(id)!` would have emitted an `undefined` column index.

Capped sites: the greedy commute's swapped join; `rebuildWithMirroredNL`; the `index-nl-mirrored-batched` win; the `BloomJoinNode` (against `preserveAttrs` — unpermuted — while `hashAttrs` stays permuted, because a physical join's advertised order *is* its emitted row layout); and QuickPick's `bestPlan`. `preserveAttrs` was hoisted above the rebuild closures so the mirrored rebuild can reach it; nothing else moved. Merge join is untouched (it never swaps its sides).

`OPT-065` is the new invariant in `docs/invariants.md`, placed directly before `OPT-014` so it sits beside `OPT-012` (ids survive a rewrite) as its position-flavoured companion.

# Use cases to exercise

The contract is **result column order is a function of the query text, not of the plan**. Worth poking at by hand:

- `select * from <big> cross join <small>` and `select * from <many> inner join <few> on …`, run **more than once** on a fresh database. One execution is not a test: the row-count estimates that decide a swap are cold on the first plan, so the permutation only appeared from the second execution onward — which is why this originally read as fuzz nondeterminism.
- `insert into dst select * from <big> join <small> on …` — the silent-wrong-write face. A column-order assertion on a `select` cannot see it.
- Three-table spines, with and without `analyze`.
- `select *` over a `using` join, and over a join with an explicit select list — both already had a real `ProjectNode` above the join and were never affected; they should still be unaffected (no second Project, same results).
- Grouped aggregates that trigger `rule-groupby-fd-simplification` (multi-column `group by` where one column is functionally determined) — the re-pointed helper must behave exactly as the deleted local copy did.

# Validation performed

- **New guard test**, `test/optimizer/join-reorder-column-order.spec.ts` — 5 cases, all passing. Each was confirmed to **fail without the fix** (temporarily short-circuiting `restoreOutputOrder` to an identity function):
  - commuted `cross join` → pre-fix `s1,s2,b1,b2` on run 2;
  - mirrored index-NL → pre-fix `f1,fk,m1,mk` on run 2;
  - hash build/probe swap (4×8 with `analyze`) → pre-fix `hb_id,hb_k,hb_v,hs_k,hs_v` on run 1;
  - three-table spine (30/10/1) → pre-fix a full reversal, `c1,k3,b1,k2,a1,k1`, on run 1;
  - `insert ... select *` → pre-fix wrote `{x:1,y:10,z:1,w:101}` instead of `{x:1,y:101,z:1,w:10}`.
- `QUEREUS_FUZZ_SEED=1447500799` on `SELECT results are deterministic`: **passes** with the fix. With the cap disabled it still **fails** at `select * from t2 cross join t1`, row 0, reporting the two key orders — so the multiset change did not blunt the property that produced the original report.
- `yarn lint` (all workspaces) and `yarn typecheck` (all workspaces): clean.
- **`yarn test` from the repo root: green**, 13m50s, exit 0, zero `failing` lines in any workspace. `packages/quereus` reported **11384 passing, 23 pending** — including all of `test/plan/` and `test/optimizer/`, so the extra `ProjectNode`s caused no golden plan-shape churn. Log: `tickets/.logs/bug-join-reordering-permutes-select-star-columns.test.log`.
- The one expectation the fix breaks, `test/optimizer/join-order-row-estimates.spec.ts` (`commutes a join whose right side is the smaller known input`), now reaches the join through `(swapped as ProjectNode).source` **and** asserts the two halves of the point: the join advertises the swapped id order, and the cap republishes the original.

# Known gaps — treat as starting points

- **The QuickPick site's cap is not proven by a test that proves QuickPick fired, and I could not make QuickPick fire at all.** The three-table spine case does permute pre-fix and pass post-fix, but a greedy commute cascading up the spine produces the same observable, and the test deliberately does not assert which rule ran (the ticket asked for the contract, not the mechanism). I then checked directly: running `test/optimizer/join-quickpick.spec.ts`, `join-order-row-estimates.spec.ts` and the new spec under `DEBUG=quereus:optimizer:rule:quickpick` logs **no** `QuickPick replaced join plan` line, and a throwaway probe over an ANALYZEd 4-table chain (5 / 100 / 1000 / 4000 rows, written both largest-first and smallest-first) did not fire it either. The rule records its diagnostics but its `bestCost < baselineCost * 0.9` gate declines — consistent with the arm on `tickets/backlog/bug-join-order-depends-on-wall-clock.md` noting the tour loop only ever evaluates 2 distinct plans. So QuickPick's cap is covered by construction and typecheck only. A reviewer who wants it exercised needs a shape where the rule actually replaces the plan; I did not find one and stopped rather than tune `quickpick` thresholds in a test, which would pin the gate rather than the contract.
- **The mirrored *batched* fan-out site (`index-nl-mirrored-batched`) has no test at all.** `tryBatchedIndexNestedLoop` returns `null` at zero per-seek latency, and the in-memory module reports 0 — so no in-memory shape can reach it. `test/optimizer/high-latency-fixture.ts` exists and is probably the way in; a reviewer who wants this covered should start there. Its cap is byte-identical in form to the serial mirror's, which is the only reason I left it.
- **The accepted row-copy cost is not measured.** One extra row copy per emitted row on a commuted or mirrored join is the stated price, carried as a `NOTE:` on the helper with the collapse-if-it-profiles tripwire. I did not profile it; the claim is structural, not measured.
- **I corrected one comment the ticket did not list**: in `join-order-row-estimates.spec.ts`, the `using`-join test's comment claimed star expansion at build time is what keeps the columns in order. That generalizes wrongly — it is true for a `using` join (which keeps a real select-list projection) and false for a bare `select *` over an `on` join, which is the bug. Reworded to say which it is and to point at the new spec.
- **No determinism-edition bump, byte-format vector, golden fixture or migration**, per the ticket: nothing persisted changes.

# Tripwires parked

- `planner/util/attr-order.ts`, on the helper: the one-row-copy-per-row cost, with "collapse a permutation-only Project over Project if it ever shows in a profile", plus the two rejected alternatives (pin the order at the positional-consumer boundaries; give the permuting nodes an explicit output permutation) so they are not re-argued.
- `test/fuzz.spec.ts`, at the multiset comparison: the generator emits `limit` without `order by`, for which even the multiset is unspecified — which rows survive the limit depends on emission order. It does not bite at the seeds tried; the recorded response is to skip the comparison for a generated SQL containing `limit` but no `order by`, not to weaken the comparison further.
- `rule-join-physical-selection.ts`: the cap adds a fourth per-candidate thing to remember in a function that already pastes each strategy into three places — one more piece of evidence for `tickets/backlog/debt-join-selection-candidate-list.md`. No refactor here, as the ticket directed.

# Board housekeeping done

- `tickets/.pre-existing-known.md`: the `bug-join-reordering-permutes-select-star-columns | in-flight` row removed.
- `tickets/backlog/bug-join-order-depends-on-wall-clock.md`: the "this is not a wrong-answer bug — both plans return the same rows" sentence qualified. Two orderings now return the same rows in the same columns, but a query without `order by` still has no specified row *sequence*; the pre-fix column-order difference is noted as fixed.
