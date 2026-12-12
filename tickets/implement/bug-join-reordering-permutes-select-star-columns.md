description: When a query selects every column from two or more joined tables, the database can return the columns in the wrong order, because it is free to swap which table it reads first and nothing puts the columns back. The same query can answer with one order the first time and the other order afterwards, and an `insert ... select *` writes the values into the wrong columns.
architecture: docs/invariants.md
files:
  - packages/quereus/src/planner/util/attr-order.ts                                # NEW — the shared order-restoring helper
  - packages/quereus/src/planner/rules/aggregate/rule-groupby-fd-simplification.ts  # `restoreOutputOrder` lives here today; re-point it at the shared helper
  - packages/quereus/src/planner/rules/join/rule-join-greedy-commute.ts             # permuting site 1
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts         # permuting sites 2-4 (mirrored index-NL, mirrored batched fan-out, hash build/probe swap)
  - packages/quereus/src/planner/rules/join/rule-quickpick-enumeration.ts           # permuting site 5
  - packages/quereus/src/planner/nodes/join-node.ts                                 # output attributes are strictly left ++ right — the reason a swap permutes
  - packages/quereus/test/optimizer/join-order-row-estimates.spec.ts                # line ~209 — the one existing expectation the fix breaks
  - packages/quereus/test/property-planner.spec.ts                                  # line ~276 — the stale "not plan-observable" note
  - packages/quereus/test/fuzz.spec.ts                                              # line ~744 — the reporting property; it DOES need a change (see below)
  - docs/invariants.md                                                              # OPT-065 goes near OPT-012 (line ~149)
difficulty: medium
repro: verified
----

# What is wrong

A `JoinNode`'s output attributes are strictly `left ++ right` (`join-node.ts`), so exchanging its two children changes the relation's output column *order*. Five optimizer sites exchange join inputs and none restores the original order. Attribute *identity* survives every one of them — so every `ColumnReferenceNode` above still reads the right value — but attribute *position* does not, and three consumers bind by position: the statement's result columns whenever no `ProjectNode` sits above the join (`isIdentityProjection` in `select-modifiers.ts` deliberately elides it for a bare `select *`, so the join *is* the output relation), `insert ... select` (source columns map onto target columns positionally), and set operations (branches align positionally).

All four reproductions below were re-confirmed on 2026-12-11 against a fresh in-memory database. The permutation usually appears only from the **second** execution onward, because the row-count estimates that decide the swap are not warm during the first plan — which is why this reads as nondeterminism in the fuzz harness while being a plain wrong-order bug underneath. Each row below is the result column order on four consecutive executions of the identical statement:

| shape | site | observed |
| --- | --- | --- |
| `select * from many inner join few on mk = fk` (few 1 row, many 40) | mirrored index-NL | `m1,mk,f1,fk` then `f1,fk,m1,mk` three times |
| `select * from a inner join c on a1 = c1` (a 20 rows, c 1 row) | mirrored index-NL | `a1,a2,c1,c2` then `c1,c2,a1,a2` three times |
| `select * from big cross join small` (big 40 rows, small 1) | greedy commute | `b1,b2,s1,s2` then `s1,s2,b1,b2` three times |
| `insert into dst select * from big inner join small on b1 = s1` | greedy commute | wrote `{x:1,y:10,z:1,w:101}`, should be `{x:1,y:101,z:1,w:10}` |

The last one is a silent wrong-write, not a cosmetic column shuffle. A 3-table QuickPick spine (`t1 join t2 on k1=k2 join t3 on k2=k3`, 30/10/1 rows) did **not** reproduce — QuickPick declined to replace the plan at that cost — but its construction is the same and it is fixed for the same reason.

# The decision, already made

**The order is restored by an order-restoring `ProjectNode` above each permuting join**, built by one shared helper. This was prototyped end to end and measured; do not re-litigate it. Record it as a `NOTE:` at the helper, naming the two rejected alternatives:

- *Pin the order at the positional-consumer boundaries instead* — stop eliding the identity projection for a `select *` whose source order is not provably stable, and make `insert ... select` and the set operations bind by attribute ID. Rejected: it touches three subsystems rather than one, and "provably stable source order" is not a concept the tree has — there is no property to test, so the elision would have to be abandoned for every `select *`, paying the row copy on non-join queries too.
- *Give `JoinNode` an explicit output permutation* — rejected as the most expensive: `computePhysical`, `getType`, `combineJoinKeys`, the FD/key shift and the equi-pair index arithmetic all assume output index equals left-then-right.

The accepted cost is one extra row copy per emitted row on a commuted or mirrored join. That is exactly the cost the aggregate precedent already accepted (`rule-groupby-fd-simplification.ts`, whose `NOTE:` says a permutation-only Project-over-Project could be collapsed later); carry the same tripwire forward on the shared helper rather than restating it per site.

# The helper

Promote `restoreOutputOrder` out of `rule-groupby-fd-simplification.ts` into `planner/util/attr-order.ts` (beside the other attribute/key helpers), generalized from `AggregateNode` to `RelationalPlanNode`:

```ts
export function restoreOutputOrder(
	rewritten: RelationalPlanNode,
	originalAttrs: readonly Attribute[],
	scope: Scope,
): PlanNode
```

Hand the rewritten node back bare when `rewritten.getAttributes()` already matches `originalAttrs` by id and position; otherwise cap it with a `ProjectNode` whose projections are bare `ColumnReferenceNode`s re-emitting each original attribute id at its new source index, with `originalAttrs.slice()` as `predefinedAttributes` and `preserveInputColumns: true`. The aggregate rule's existing body is the model — it passed `newAttrs` explicitly, which the shared version does not need: the new node's own `getAttributes()` is authoritative at every caller.

**It must fail loudly.** The present implementation does `newIndexById.get(attr.id)!`. An original attribute missing from the rewritten node means the rewrite changed the attribute *set*, not just the order; raise `quereusError(..., StatusCode.INTERNAL)` rather than producing an `undefined` column index. (Existence-flag joins are excluded by the current guards, but the helper is about to acquire four more callers.)

Re-point `rule-groupby-fd-simplification.ts` at the shared helper and delete its local copy — one implementation, not two.

# The five sites

- **`rule-join-greedy-commute.ts`** — capture `node.getAttributes().slice()` before the swap, cap the `withChildren([right, left, cond])` result.
- **`rule-join-physical-selection.ts` `rebuildWithMirroredNL`** — cap the new `JoinNode`.
- **`rule-join-physical-selection.ts` mirrored batched fan-out** — the `bestAlgo === 'index-nl-mirrored-batched'` return. It passes no `preserveAttrs`, so the node derives `[...right, ...leftRebuilt]`; cap it against `preserveAttrs`.
- **`rule-join-physical-selection.ts` hash build/probe swap** — cap the `BloomJoinNode` against `preserveAttrs` (the unpermuted logical order), not against `hashAttrs`.
- **`rule-quickpick-enumeration.ts`** — cap `bestPlan` against the original `JoinNode`'s attributes.

**`hashAttrs` itself is load-bearing and must stay.** Its `INVARIANT:` comment is right: a physical join's advertised attribute order *is* its emitted row layout, so the permutation is what keeps `emitBloomJoin`'s `[...leftRow, ...rightRow]` consistent with `getAttributes()`. The fix goes *above* the physical node, never by un-permuting `hashAttrs`. The same reasoning covers the merge path's existing "takes `preserveAttrs` unpermuted because it never swaps its sides" note — leave merge alone.

Note the interaction with `tickets/backlog/debt-join-selection-candidate-list.md`: that ticket's complaint is that each join strategy has to be pasted into three places in this function, and the cap adds a fourth thing to remember per candidate. Do not refactor the function here — but the cap is one more piece of evidence for it.

# Stale comments to correct

- `rule-join-physical-selection.ts`, the block beginning `// Order is harmless: column references resolve by id at runtime, …`. This is the belief the bug disproves; delete the "harmless" claim and say what is actually true — ids survive, positions do not, and the cap is what makes positions survive. Keep the surrounding facts that are still correct (no ancestor Sort was elided; emitted *row* order for a query without `ORDER BY` is permitted to change).
- `rule-join-greedy-commute.ts`, the `Safety:` block's `ColumnReferenceNode uses attribute IDs, so swapping sides preserves semantics` — true of values, false of positions.
- `packages/quereus/test/property-planner.spec.ts` ~line 276 records that the greedy commute is "not plan-observable through this diff". True of the op/node_type stream it diffs, but the swap *is* observable in the result column order, and after this change it also adds a `PROJECT` to the stream. Add that line so the next reader does not re-derive it.

# The reporting test DOES need a change

The fix ticket asserted the fuzz property "needs no change". That is wrong, and it is the one finding the fix stage added. With the column order fixed, `QUEREUS_FUZZ_SEED=1447500799` still fails — but later (test 49 instead of test 2) and for a different reason:

```
Determinism violation at row 1
  SQL: select * from t1 cross join t3
  R1: {"c_real0":-95.95,"c_text1":"#p\"","c_real0:1":-34.34,"c_int1":238}
  R2: {"c_real0":-66.66,"c_text1":"y%yTj6XC5Y","c_real0:1":-97.97,"c_int1":-322}
```

Same key order, different *rows* — the two executions emit the same rows in a different sequence, because warm statistics flip the plan between them and a cross join's emission order follows its drive order. A query without `ORDER BY` has no specified row order, so this is not a defect; the property is simply over-strict, having compared row *sequences* positionally.

**Make the property compare multisets**: sort the per-row `JSON.stringify` strings before comparing. Measured both ways against that seed — with the engine fix it passes, and without the engine fix it still fails (`select * from t2 cross join t1`, row 0), so the property keeps catching the column-order defect, which is what made it a useful report.

A warm-up-execution variant (discard one run, compare runs 2 and 3) also makes the seed pass, but it masks the column-order bug completely — verified, and rejected for that reason.

Keep the `JSON.stringify` per row: it is key-order sensitive, which is precisely what detects a column permutation.

- NOTE: the generator emits `limit` without `order by`, for which even the multiset is unspecified — which rows survive the limit depends on emission order. It does not bite at the seeds tried; if it ever reports a spurious multiset difference, skip the comparison for a generated SQL containing `limit` but no `order by` rather than weakening the comparison further.

# Measured blast radius

`yarn workspace @quereus/quereus run test` with the prototype in place: **5614 passing, 1 failing.** No `test/plan/` or `test/optimizer/` golden plan-shape churn at all — the fix ticket's "expect plan-shape churn, budget for updating them" was pessimistic. The single failure:

```
test/optimizer/join-order-row-estimates.spec.ts:209
  rule-join-greedy-commute row-count arm > commutes a join whose right side is the smaller known input
  AssertionError: expected a swap: expected ProjectNode{ …(13) } to be an instance of JoinNode
```

Update it to expect the cap and reach the join through `(swapped as ProjectNode).source`, and — since it is already the test that owns this rule's swap — have it additionally assert the restored attribute order, which is the whole point of the cap.

`yarn test` from the repo root bails at the first failing workspace, so only `plugin-loader` and `quereus` ran in that measurement. Get a green full run before handing off.

# Cross-cutting obligations

- **`docs/invariants.md`: add `OPT-065`**, placed near `OPT-012` (`withChildren` preserves attribute IDs), which it complements — ids survive a rewrite, *and* a rewrite that permutes output positions restores them before publishing. Follow the existing entry form exactly: a `### OPT-065 — <title>` heading, then `code:` / `guard:` / `doc:` lines, then a prose paragraph. Highest existing optimizer number is `OPT-064`.
- **No determinism-edition bump, byte-format vector, golden fixture or migration.** Nothing persisted changes; this is plan shape and in-memory row layout only. `docs/determinism.md` says nothing about column order and needs no edit — the invariant entry is the right home.
- `tickets/backlog/bug-join-order-depends-on-wall-clock.md` covers the *other* QuickPick problem (a wall-clock-bounded search making plan choice depend on machine speed) and stays separate. Its claim that "this is not a wrong-answer bug — both plans return the same rows" needs qualifying either way: before this fix, two QuickPick orderings of a `select *` differ in result column order; after it, they return the same rows in the same columns but not necessarily in the same row sequence. This ticket lands first, so qualify that sentence there now.
- **Remove this failure's entry from `tickets/.pre-existing-known.md`** (the `bug-join-reordering-permutes-select-star-columns | in-flight | 2026-12-11` row).

# The guard test

One new spec, at the lowest layer that reproduces the defect — an engine-level assertion on result column order, not a plan-shape assertion:

- the three shapes in the table above that reach a distinct permuting site (greedy commute via `cross join`, mirrored index-NL, hash build/probe swap), each executed **at least twice** so the cold-plan and warm-plan paths are both covered — a single execution passes even today;
- a 3-table QuickPick spine. It does not reach the rewrite at the row counts tried, so pin the shape and assert the order rather than asserting which rule fired; if you cannot make QuickPick fire at all with `quickpick` tuning enabled, say so in the handoff instead of leaving a test that proves nothing;
- the `insert ... select *` positional write — the data-corruption face of the same defect, and the one a column-order assertion on a `select` would not catch.

One test per behaviour; do not also assert plan shape (`test/plan/` owns that, and asserting the `PROJECT` here would re-pin the mechanism rather than the contract).

# TODO

## Phase 1 — the helper

- Create `packages/quereus/src/planner/util/attr-order.ts` with the shared `restoreOutputOrder`, generalized to `RelationalPlanNode`, raising `StatusCode.INTERNAL` when an original attribute id is absent from the rewritten node.
- Carry the accepted-cost `NOTE:` (one row copy per emitted row; collapse a permutation-only Project-over-Project if it ever shows in a profile) and the two rejected alternatives onto the helper.
- Re-point `rule-groupby-fd-simplification.ts` at it and delete its local `restoreOutputOrder`.

## Phase 2 — the five sites

- Cap the greedy commute's swapped join.
- Cap `rebuildWithMirroredNL`, the mirrored batched fan-out return, and the `BloomJoinNode` (against `preserveAttrs`, leaving `hashAttrs` permuted).
- Cap QuickPick's `bestPlan`.
- Correct the three stale comments (the "Order is harmless" block, the greedy-commute safety argument's position claim, and `property-planner.spec.ts`'s "not plan-observable" note).

## Phase 3 — tests and docs

- Add the guard test (column order across the permuting shapes, each run twice; plus the `insert ... select *` positional write).
- Make `fuzz.spec.ts`'s determinism property compare multisets, with the `limit`-without-`order by` tripwire as a `NOTE:`.
- Update `test/optimizer/join-order-row-estimates.spec.ts:209` to expect the cap and assert the restored order.
- Add `OPT-065` to `docs/invariants.md` with `code:` / `guard:` / `doc:` lines.
- Qualify the "both plans return the same rows" sentence in `tickets/backlog/bug-join-order-depends-on-wall-clock.md`.
- Remove the entry from `tickets/.pre-existing-known.md`.

## Phase 4 — validation

- `QUEREUS_FUZZ_SEED=1447500799 yarn workspace @quereus/quereus run test --grep "SELECT results are deterministic"`.
- `yarn lint` and `yarn typecheck`, then a green `yarn test` from the repo root (it bails at the first failing workspace, so a green quereus package is not a green run).
