description: A query that keeps only the rows whose id appears in a list built at run time used to read whole tables; it now reads only the matching rows. Two independent planner mistakes were fixed — an index comparison that looked at names instead of what the indexes describe, and a row-count estimate that ignored the list's size.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/vtab/index-descriptor.ts                  # NEW `imposesSameOrder` + private `sameKeyColumnOrder`
  - packages/quereus/src/planner/nodes/key-set-semi-join-node.ts   # `seekPreservesTargetOrder` l.87 now calls it; NEW private `semiRows` helper
  - packages/quereus/src/planner/util/key-utils.ts                 # NEW private `semiJoinRowCap`; semi/anti branch at ~l.444 reports `leftKeyCovered` and the cap
  - packages/quereus/src/planner/nodes/join-utils.ts               # `joinPhysicalRows` doc only — no logic change
  - packages/quereus/test/optimizer/key-set-seek.spec.ts           # 2 new cases; the `compound shape` fixture gained a `tag` table
  - packages/quereus/test/optimizer/join-row-estimates.spec.ts     # 1 new case + a new describe block
  - docs/optimizer-rules.md, docs/optimizer.md, docs/optimizer-joins.md, docs/optimizer-fd.md, docs/optimizer-costing.md
----
Both arms of the implement ticket landed. `yarn lint` clean; `yarn test` from the repo root green — **11402 passing, 23 pending, 0 failing** in `@quereus/quereus`, every other workspace green, `Done in 16m 49s`, no plan-golden churn.

# What changed

## Arm 1 — the order gate compares what the descriptors describe, not their names

`seekPreservesTargetOrder` (`key-set-semi-join-node.ts:87`) replaced its `walk.index.name !== pushdown.accessPath.index.name` test with `imposesSameOrder(walk.index, pushdown.accessPath.index)`, a new export on `vtab/index-descriptor.ts` with three arms in order: same `name` (the historical answer, so no previously-accepted plan changes), both `role: 'primary'` (the authority the `IndexDescriptor` doc comment already states), or both single-column with one key column agreeing on `columnIndex`, on `desc`, and on collation via `normalizeCollationName`. The two checks that follow the clause — exactly one key column, and the leaf's advertised `providesOrdering` matching that key column — are untouched and now also serve as the guard on the role arm: a composite primary key advertises a multi-entry ordering and fails the length check, so a module that misdescribes one cannot reach the subsequence claim. `rule-key-set-seek`'s merge-arm gate (~l.592) needed no edit; it calls the predicate.

## Arm 2 — a semi join over a unique probe column is capped by its key side

`analyzeJoinKeyCoverage`'s `semi`/`anti` branch now reports `leftKeyCovered` from the same `isUnique(equiPairs.map(p => p.left), leftRel)` read the inner/cross arms use, instead of the hardcoded `false`, and for `semi` only returns `estimatedRows` from a new private `semiJoinRowCap`: `min(floor(keyRows), estimateJoinRows(probeRows, keyRows, 'semi'))` when the probe column is unique and both counts are numbers. Clamped against the heuristic rather than replacing it, so the number can only move down. `anti` keeps `undefined`. `KeySetSemiJoinNode.estimatedRows` and its `computePhysical` stamp both route through one new private `semiRows` helper over that analysis, so the two readings cannot drift. `joinPhysicalRows` itself is unchanged (doc only), and `estimateJoinRows`'s own `semi` arm is deliberately untouched.

New module edge: `planner/util/key-utils.ts` now imports `estimateJoinRows` from `planner/nodes/join-utils.js`. No cycle — `join-utils` imports only `util/fd-utils` from `util/`, and `bloom-join-node` already imports both modules.

# Measured

The ticket's `CountingMemoryModule` reproduction was run and deleted (not landed, per the ticket). Rows read on the four-table query, 300 copies in `Entity`/`Instance`, after `analyze`:

| | Entity | Instance | Solid |
|---|---|---|---|
| arm 2's cap disabled (arm 1 in place) | 304 | 300 | 1 |
| both arms | **6** | **3** | 1 |

Result rows identical in both (`150/151/152`, template `Template`). The baseline was measured by temporarily short-circuiting `semiJoinRowCap` to `undefined` and restoring it, which also confirms the attribution the ticket predicted: **arm 2 alone produces the whole improvement; arm 1 changes nothing measurable on the shipped modules**, because both of them name the seek plan and the ordering walk identically, so arm 1 of `imposesSameOrder` (same `name`) is what fires here.

# Tests added — three, each the reproduction of one arm at the layer where it went wrong

Each was verified non-vacuous by reverting the production change under it and watching it fail.

- `key-set-seek.spec.ts`, `seekPreservesTargetOrder` describe — **"holds when the seek index is the walk index under a per-plan alias"**. Rebuilds the planned pushdown's descriptor with `name: '_primary_4'` (`role` untouched) and asserts the predicate still holds. Fails on the name comparison. The sibling case asserting `v in (select …)` returns `false` still passes, which is what shows the collation/column arm does not over-claim across two genuinely different indexes.
- `join-row-estimates.spec.ts`, new `analyzeJoinKeyCoverage: the semi-join cap (unit)` describe — **"caps a semi join at the key side only when the probe column is unique"**. One case covering `semiJoinRowCap`'s whole contract: capped over a unique probe column (3, not the heuristic's 150), no cap over a non-unique one, the clamp never raising the estimate above the heuristic, and `anti` proving nothing.
- `key-set-seek.spec.ts`, `compound shape` describe — **"seeks the table joined ABOVE a key-list semi join instead of walking it"**. Asserts rows-read consequence as plan shape: exactly one `IndexScanNode` survives (the seek target's own walk leaf), no hash semi join, and the table joined above is reached by `IndexSeekNode`. With the cap disabled the plan becomes `HashJoin(KeySetSemiJoin(IndexScan entry), IndexScan tag)` — two scans — and the test fails.

# Flags for review

**The ticket's suggested query for the third test does not regress, so the fixture changed.** The ticket proposed asserting on `… from entry e join txn t on t.id = e.txn_id where e.id in (select … from json_each(…))` in the existing `compound shape` fixture. Measured, that shape seeks `txn` *with or without* the cap: `txn` is 2000 rows and joined on its own primary key, so an index-nested-loop beats draining it at both 500 and 10 probe rows — only the estimate changes (500 → 10), not the plan. The regression needs a table **smaller than half the probe side and joined on a secondary index**, which is what the real reproduction had (`Instance`, 300 rows, via `idx_inst_entity`). So the fixture gained a `tag (id integer primary key, entry_id integer, label text)` table with `idx_tag_entry` and 300 rows, analyzed. The three sibling tests in that describe were re-run and are unaffected (they never reference `tag`). A reviewer who prefers the assertion not to carry its own fixture row should know the cheaper shape genuinely does not reproduce.

**`imposesSameOrder`'s third arm has no test.** Arm 1 (same name) is covered by every pre-existing case; arm 2 (both `role: 'primary'`) by the new alias case. Arm 3 — two *distinct* single-column descriptors agreeing on column, direction and collation — is reachable in principle (two secondary indexes over one column) but no module in this repo produces it and no test pins it, including the collation clause the arm exists for. The clause is the conservative direction (comparing collation can only decline), so the risk is a missed optimization, not a wrong order claim. Left untested on the "tests must pay for themselves" bar; a reviewer may reasonably disagree.

**Arm 2's blast radius is wider than the reproduction.** The cap lands in `analyzeJoinKeyCoverage`, so it applies to *every* semi join with a unique probe column — the hash (`BloomJoinNode`) and merge (`MergeJoinNode`) semi joins too, not only the key-set rewrite. That is intended (the ticket's whole point is that the node and the joins it replaces must agree), and the clamp makes it monotone — the estimate can only decrease against what each of those joins reported before. The full suite including the plan goldens is green, which is the evidence it was checked; it is not a proof that no plan anywhere gets worse, since a smaller estimate can make a nested loop look better than a hash join on a shape no test covers.

**`leftKeyCovered` for `semi`/`anti` is now a real value where it was hardcoded `false`.** Re-verified at HEAD: the only readers of either flag are inside `key-utils.ts`'s own `inner`/`cross`/`left`/`right` branches, which the semi/anti early return never reaches, plus the new test. Nothing else in `packages/` reads them.

**A measured key side of 0 rows yields a cap of 0.** Deliberate, matching the file's stated invariant that `undefined` is the only spelling of unknown. Verified that a never-analyzed table's scan stamps `undefined` rather than 0, so the clamp does not fire there — but note `docs/optimizer-rules.md` already records `bug-row-estimate-conflates-unknown-and-zero` as an open ticket about exactly this conflation elsewhere in the cost model. If that ticket changes how 0 is spelled, `semiJoinRowCap`'s doc comment is a site to revisit.

**One pre-existing flake, not filed.** The first full `yarn test` run failed one test — `@quereus/sync`, `test/sync/snapshot-resume.spec.ts`, "checkpoint invariant probe / every checkpoint this run saves is fully backed by rows already applied", `Timeout of 10000ms exceeded`. Outside this diff (the change is entirely in `@quereus/quereus`'s planner and vtab layers). Re-run alone: 879 passing, 0 failing. Re-run as part of a second full suite: green. It is the load-starvation class `AGENTS.md` already documents one tier down, so no `.pre-existing-error.md` was written — a triage pass dispatched at a failure that does not reproduce would have nothing to fix. Logs: `tickets/.logs/bug-a-semi-join-on-a-key-from-a-short-list.test.log` (the flake) and `.test2.log` (green).

# Deliberately not in scope — unchanged from the implement ticket

`json_each`'s `value` column is typed `ANY` and `rule-key-set-seek` still refuses to seek an `INTEGER` key column with an `ANY` key list. That refusal is sound and stays; whether the engine should convert each key of an `ANY` list the way `=` compares is the open product call in `tickets/blocked/any-typed-key-list-does-not-seek`. SiteCAD casts its lists.

The key source's row estimate stays advisory: `json_each('[150,151,152]')` const-folds to a `TableLiteralNode` whose `rowCount` is the pre-fold estimate the table-valued function gave (10), not the 3 rows materialization produces, because materialization is deferred to run time. Arm 2 therefore bounds the semi join at 10 rather than 3 in that shape — enough to move every join above it to a seek, which is what the measurement shows.
