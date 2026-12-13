description: A query that keeps only the rows whose id appears in a list built at run time used to read whole tables; it now reads only the matching rows. Two independent planner mistakes were fixed — an index comparison that looked at names instead of what the indexes describe, and a row-count estimate that ignored the list's size — plus, found in review, a case where the new estimate claimed a limit the query could exceed.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/vtab/index-descriptor.ts                        # `imposesSameOrder` + private `sameKeyColumnOrder`; review added the `reverse` precondition
  - packages/quereus/src/planner/nodes/key-set-semi-join-node.ts         # `seekPreservesTargetOrder` calls it; private `semiRows`; review added private `coveragePairs`
  - packages/quereus/src/planner/util/key-utils.ts                       # private `semiJoinRowCap`; semi/anti branch reports `leftKeyCovered` and the cap
  - packages/quereus/src/planner/analysis/comparison-collation.ts        # review: NEW `isValueDiscriminatingEqualityOfTypes` (node-level predicate refactored onto it)
  - packages/quereus/src/planner/nodes/join-utils.ts                     # `joinPhysicalRows` doc only — no logic change
  - packages/quereus/test/optimizer/key-set-seek.spec.ts                 # 4 new cases (2 implement, 2 review); `compound shape` fixture gained a `tag` table
  - packages/quereus/test/optimizer/join-row-estimates.spec.ts           # 1 new case + a new describe block
  - docs/optimizer-rules.md, docs/optimizer.md, docs/optimizer-joins.md, docs/optimizer-fd.md, docs/optimizer-costing.md
----
Landed. Implement in `ticket(implement): bug-a-semi-join-on-a-key-from-a-short-list-reads-the-whole-table`; this review pass fixed three further findings in place.

# What the query does now

A filter like `where e.id in (select … from json_each('[150,151,152]'))`, with other tables joined above it, used to read every row of each table involved. Measured on the ticket's four-table reproduction (300 copies in `Entity`/`Instance`, after `analyze`):

| | Entity | Instance | Solid |
|---|---|---|---|
| before arm 2 (arm 1 in place) | 304 | 300 | 1 |
| after both arms | **6** | **3** | 1 |

Result rows identical. Arm 2 produces the whole improvement on the shipped modules; arm 1 changes nothing measurable there, because both modules name the seek plan and the ordering walk identically.

# Arm 1 — the order gate compares what the descriptors describe, not their names

`seekPreservesTargetOrder` replaced its `walk.index.name !== pushdown.accessPath.index.name` test with `imposesSameOrder(walk.index, pushdown.accessPath.index)`, a new export on `vtab/index-descriptor.ts`. A module may name each access plan uniquely so that two plans over one index in one statement do not collide in its plan registry, and the same index then arrives as `_primary_` on the walk and `_primary_4` on the seek — a name comparison declines every such seek and walks the target end to end.

The predicate requires the two descriptors to agree on scan direction (`reverse`), and then accepts on any of: the same `name` (the historical answer, so no previously-accepted plan changes), both `role: 'primary'` (the authority the `IndexDescriptor` doc comment already states), or both single-column with one key column agreeing on `columnIndex`, on `desc`, and on collation via `normalizeCollationName`. The two checks that follow the clause — exactly one key column, and the leaf's advertised `providesOrdering` matching that key column — are untouched and serve as the guard on the role arm: a composite primary key advertises a multi-entry ordering and fails the length check, so a module that misdescribes one cannot reach the subsequence claim. `rule-key-set-seek`'s merge-arm gate needed no edit; it calls the predicate.

# Arm 2 — a semi join over a unique probe column is capped by its key side

`analyzeJoinKeyCoverage`'s `semi`/`anti` branch reports `leftKeyCovered` from the same `isUnique(equiPairs.map(p => p.left), leftRel)` read the inner/cross arms use instead of a hardcoded `false`, and for `semi` only returns `estimatedRows` from a new private `semiJoinRowCap`: `min(floor(keyRows), estimateJoinRows(probeRows, keyRows, 'semi'))` when the probe column is unique and both counts are numbers. Clamped against the heuristic rather than replacing it, so the number can only move down. `anti` keeps `undefined` — it emits the rows *not* found in the key side, which the key side's size does not bound at all.

`KeySetSemiJoinNode.estimatedRows` and its `computePhysical` stamp both route through one private `semiRows` helper over that analysis, so the two readings cannot drift. `estimateJoinRows`'s own `semi` arm is deliberately untouched: it has no key information and also backs `relativeRows`.

The cap is not confined to the key-set rewrite — it applies to every semi join with a unique probe column, the hash (`BloomJoinNode`) and merge (`MergeJoinNode`) semi joins included. That is intended: the node and the joins it replaces must agree, and the clamp makes the change monotone (each of those joins can only report a smaller number than before).

The key source's row estimate stays advisory: `json_each('[150,151,152]')` const-folds to a `TableLiteralNode` whose `rowCount` is the pre-fold estimate the table-valued function gave (10), not the 3 rows materialization produces, because materialization is deferred to run time. The semi join is therefore bounded at 10 rather than 3 in that shape — enough to move every join above it to a seek.

# Deliberately out of scope

`json_each`'s `value` column is typed `ANY` and `rule-key-set-seek` still refuses to seek an `INTEGER` key column with an `ANY` key list. That refusal is sound and stays; whether the engine should convert each key of an `ANY` list the way `=` compares it is the open product call in `tickets/blocked/any-typed-key-list-does-not-seek`.

# Review findings

## Found and fixed in this pass

**1. The new cap minted key coverage from a case-insensitive equality, claiming a limit the query exceeds** (`repro: verified`). Every other caller of `analyzeJoinKeyCoverage` passes `valueFactPairs(...)` — pairs whose comparison is value-discriminating — and `valueFactPairs`' own doc comment says a non-BINARY comparison "must not mint equivalence classes, determination FDs, key coverage, or monotonicity claims", because such a comparison matches value-*different* rows. `KeySetSemiJoinNode.semiRows` handed in its raw attribute pair, having no `EquiJoinPair` object to read the flag from.

Reproduced on a 400-row table whose `name` is a BINARY primary key carrying a NOCASE secondary index, joined `name in (select s from nsrc)` with `nsrc.s` declared NOCASE: `x1` and `X1` are two distinct primary-key rows and both survive against the single key `X1`, so the node emitted **6** rows while stamping `physical.estimatedRows: 3` — a *proven* cap below the truth, which is worse than the overestimate it replaced. Fixed with a private `coveragePairs()` that gates the pair on a new `isValueDiscriminatingEqualityOfTypes`; the existing node-level `isValueDiscriminatingEquality` was refactored onto that types-level core, so the rule still has one definition. The premise is now stated on `analyzeJoinKeyCoverage`'s `equiPairs` parameter, on `semiJoinRowCap`, and in `docs/optimizer-costing.md`.

Returning no pair does not lose the ≤1-row case: `isUnique([], rel)` *is* the at-most-one-row predicate, so a provably single-row target still caps — correctly, whatever the comparison collation. Recorded as a comment at the site.

**2. `imposesSameOrder` ignored scan direction.** The predicate is documented as answering whether a walk of one descriptor emits in the same order as a walk of the other, but it did not compare `reverse` — which `IndexDescriptor` documents as the one structural record of scan direction, naming emission-order consumers as its readers. A reversed seek over the walk's own index therefore returned `true`. Not reachable to a wrong order claim today (the `providesOrdering` clause below catches a reversed *walk*, and `rule-key-set-seek` never builds a reversed seek descriptor), so this was a hole in a newly exported general predicate rather than a live defect — but it is one line to close, and every case it newly declines was either already declined downstream or unsound. Documented in all four docs that describe the predicate.

**3. `docs/optimizer-rules.md` asserted a stale fact and cited a ticket that has landed.** The merge-arm gate paragraph claimed the gate "is inert on BOTH shipped backends, whose physical row estimate for a freshly-populated table reads 0 … that unknown-spelled-as-zero conflation is tracked by `bug-row-estimate-conflates-unknown-and-zero`". Measured: a never-analyzed 500-row memory table stamps `undefined`, not 0. And that ticket was split into six implement tickets in `ada68c9a4` (September) and is on neither the board nor `.pruned-tickets.jsonl`. The sentence also contradicted `optimizer-costing.md`'s stated invariant that `undefined` is the only spelling of unknown, and the rule's own source `NOTE:`, which is already correct. Rewritten to match the source comment. The implement handoff leaned on the stale half of that sentence.

## Checked and left as it is

- **The implementer's three tests all pay for themselves** — each is the reproduction of one arm at the layer where it went wrong, and each was verified non-vacuous. None cut. The `analyzeJoinKeyCoverage` semi-cap unit test bundles four assertions in one `it`; they are four faces of one contract, so splitting them would add overhead rather than clarity.
- **The `tag` fixture row in the `compound shape` describe is justified.** Re-confirmed the handoff's claim that the cheaper `txn` shape the ticket originally proposed does not regress: `txn` is joined on its own primary key, so an index-nested-loop beats draining it at both 500 and 10 probe rows and only the estimate moves. A regression needs a table smaller than half the probe side and joined on a *secondary* index, which is what `tag` supplies.
- **`imposesSameOrder`'s third arm remains untested**, as the handoff said. No module in this repo produces two distinct single-column descriptors over one column, and the clause (including its collation comparison) is the conservative direction — the risk is a missed optimization, not a wrong order claim. Agreed with leaving it rather than pinning it synthetically.
- **A key side measured at 0 giving a cap of 0** is correct. Re-verified that a never-analyzed table stamps `undefined` rather than 0, so the clamp does not fire there, and an analyzed empty table really does produce 0 rows.
- **`leftKeyCovered` for `semi`/`anti` is a real value where it was hardcoded `false`.** Re-verified at HEAD: the only readers of either flag are inside `key-utils.ts`'s own `inner`/`cross`/`left`/`right` branches, which the semi/anti early return never reaches, plus the new test.
- **No module cycle from the two new import edges.** `planner/util/key-utils.ts` → `planner/nodes/join-utils.ts` is safe because `join-utils` imports only `util/fd-utils` from `util/`; `nodes/key-set-semi-join-node.ts` → `planner/analysis/comparison-collation.ts` is an edge `nodes/join-node.ts` already has.
- **`planner/util/relative-rows.ts`'s "key coverage is not re-derived" comment is still accurate** after the cap.
- **`semiRows` runs a key-coverage analysis inside the logical `estimatedRows` getter**, where `BloomJoinNode` keeps the plain heuristic there and does the analysis only in `computePhysical`. The node exists only after join selection, so that getter is read rarely; nothing was measured, so no note was added for it.

## Nothing filed, nothing parked

No tickets and no tripwires. Each finding resolved at one site inside this change's own diff, so none needed deferring, and neither of the first two is conditional: finding 1 was a demonstrated wrong number in the cost model and finding 2 a contract hole in a new export. Arm 2's blast radius beyond the reproduction stays a known, intended, monotone widening rather than a parked concern — the full suite including the plan goldens is green, which is evidence it was checked, not proof that no uncovered plan shape gets worse.

# Validation

`yarn lint` clean across every workspace. `yarn test` from the repo root green: `@quereus/quereus` **11404 passing, 23 pending, 0 failing** (+2 over the implement handoff — the two review tests), every other workspace green, no plan-golden churn. `@quereus/sync`'s `snapshot-resume.spec.ts`, which the implement handoff reported flaking once under load, did not recur, so no `.pre-existing-error.md` was written.

New tests, each verified to fail with the production change under it reverted:

- `key-set-seek.spec.ts`, `seekPreservesTargetOrder` — **"holds when the seek index is the walk index under a per-plan alias"** (implement): rebuilds the planned pushdown's descriptor with `name: '_primary_4'`, `role` untouched, and asserts the predicate still holds.
- `key-set-seek.spec.ts`, `seekPreservesTargetOrder` — **"fails when the seek walks the same index BACKWARDS"** (review, finding 2): returns `true` without the `reverse` precondition.
- `key-set-seek.spec.ts`, `collation cover` — **"does not cap the row estimate at the key count when the comparison is NOCASE"** (review, finding 1): 3 against 6 rows without the gate.
- `key-set-seek.spec.ts`, `compound shape` — **"seeks the table joined ABOVE a key-list semi join instead of walking it"** (implement): asserts the rows-read consequence as plan shape — exactly one `IndexScanNode` (the seek target's own walk leaf), no hash semi join, the table joined above reached by `IndexSeekNode`. With the cap disabled the plan becomes two scans under a hash join.
- `join-row-estimates.spec.ts`, `analyzeJoinKeyCoverage: the semi-join cap (unit)` (implement): one case over `semiJoinRowCap`'s whole contract — capped over a unique probe column, no cap over a non-unique one, the clamp never raising the estimate above the heuristic, and `anti` proving nothing.
