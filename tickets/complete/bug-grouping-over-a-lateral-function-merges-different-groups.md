---
description: When the right side of a join is computed separately for each left row (as with `cross join lateral json_each(…)`), the planner treated facts true within one computation as true of the whole result, so grouping merged different groups, `distinct` kept duplicates and `order by` returned rows out of order. Fixed and reviewed.
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/analysis/call-local-facts.ts
  - packages/quereus/src/planner/nodes/join-node.ts
  - packages/quereus/src/planner/nodes/join-utils.ts
  - packages/quereus/src/planner/nodes/fanout-lookup-join-node.ts
  - packages/quereus/src/planner/nodes/table-function-call.ts
  - packages/quereus/src/planner/util/key-utils.ts
  - packages/quereus/test/logic/03.5.2-lateral-facts-hold-per-left-row.sqllogic
  - packages/quereus/test/lateral-per-left-row-facts.spec.ts
  - docs/optimizer-fd.md
  - docs/optimizer-joins.md
  - docs/optimizer-rule-families.md
  - docs/optimizer-retrieve.md
  - docs/invariants.md
repro: verified
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-grouping-the-items-of-lists-by-two-columns-gives-wrong-counts`).

# What was wrong and what changed

Functional dependencies and unique keys compare pairs of rows. When a join evaluates its right side once per left row, the right side's claims are proved only between rows of one evaluation, but the join published them for its whole output.

`factsHoldPerLeftRowOnly(right, left)` now detects such a right side: it reads the left row, or it is non-deterministic. `propagateJoinFds`, `combineJoinKeys` and `analyzeJoinKeyCoverage` take the answer as a required argument and drop the right side's dependencies and keys, unless the left side has at most one row. The product key `(left key, right key)` is still published. Rows always drawn from one stored table, such as the inner seek of an index-nested-loop join, are exempt. The rule is OPT-066 in `docs/invariants.md`.

# Review findings

**Fixed in this pass**

- **Wrong answer still reachable: a deterministic table function with a non-deterministic argument.** `TableFunctionCallNode.computePhysical` reported the function's own determinism and ignored its arguments, so `json_each(json_array(random()))` looked deterministic and the new test missed it. The planner usually caches such a call, which hides the problem, but it does not cache one that also reads an enclosing query. There, grouping three left rows by the function's columns gave 2 groups per outer row where 6 were correct. The node now reports only what the function itself rules out and merges the rest from its arguments, as scalar calls already did; the same applies to `readonly` and `idempotent`. No other plan node reports `deterministic: true` over its children. A case was added to the `03.5.2` logic file.
- **Stale docs.** `docs/optimizer-rule-families.md` still showed `equiPairs?` as optional, did not mention per-left-row right sides, and said `getType()` must not read physical properties, which `JoinNode.getType()` now does for determinism. All three are corrected. `docs/optimizer-retrieve.md` now says a function's advertised determinism also depends on its arguments.

**Tripwire**

- An index-nested-loop join can put its seek under a `distinct`, which the exemption does not list, so that join loses the right side's keys. That costs optimizations, not correctness. Parked as a `NOTE:` on `isSubsetOfFixedRelation` in `call-local-facts.ts`.

**Checked, nothing to change**

- *Correctness.* A throwaway script compared 17,280 `group by`, `distinct` and `order by` queries with the same query over the join's rows copied to a plain table: 4 left sides, 24 right sides (functions, limits, aggregates, windows, unions, CTEs, views, seeks), 6 join forms. No mismatches. It ran before the table-function fix and left out non-deterministic right sides, which were checked by hand.
- *The exemption's two assumptions* (the implementer noted nothing enforces them). Both hold in the code: `computeCoveredKeysForConstraints` skips constraints that read another relation, and `IndexSeekNode` declines the one-row claim when a seek key holds a column. `constraint-extractor.spec.ts` covers the first directly.
- *Reading `.physical` while the plan is being built.* Plan nodes are immutable except `RecursiveCTENode.setRecursiveCaseQuery`, and its recursive case refers to a separate working-table node, so nothing stale is cached. A recursive CTE with a lateral join in its recursive case returned the right rows.
- *Hash and merge joins passing `false`.* Both rules that build them decline when either side reads the other.
- *Other joins that pair a row with a per-row lookup.* `AsofScanNode` already drops the right side's dependencies; `AsyncGatherNode` evaluates each child once.
- *Shortened invariants OPT-001, OPT-040, OPT-064, OPT-065.* Wording only; each rule still says the same thing.
- *Tests from the implement stage.* Each covers a distinct shape; none cut.
- *Semi-join row cap using one evaluation's count.* An estimate, not an answer; same class as `bug-index-nested-loop-join-reports-one-lookup-as-its-row-count`, left there.

**No new tickets.** The one defect found was a single site and is fixed.

# Validation

After the fix: engine suite 11,452 passing, 23 pending, 0 failing, plus the 25 performance sentinels; engine lint (which type-checks the tests), the library build and `docs:check` pass; `quereus-store` 2,031, `quereus-isolation` 485, `quereus-sync` 879 and `plugin-loader` 119 passing. In store mode only the logic files matching `03.` or `07.` were rerun (48 passing); the implement stage ran all 408. The remaining workspaces, the UI bundles, `bench:gate` and the strict modes were not rerun. The tripwire comment was added after these runs.
