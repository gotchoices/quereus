---
description: When the right side of a join is computed separately for each left row (as with `cross join lateral json_each(…)`), the planner treated facts true within one computation as true of the whole result, so grouping merged different groups, `distinct` kept duplicates and `order by` returned rows out of order. Fixed; needs review.
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/analysis/call-local-facts.ts   # new: `factsHoldPerLeftRowOnly`, the structural test
  - packages/quereus/src/planner/cache/correlation-detector.ts   # `readsColumnsOf` / `collectExternalReferences` now accept a scalar reader
  - packages/quereus/src/planner/nodes/join-node.ts   # computes the test once per node
  - packages/quereus/src/planner/nodes/join-utils.ts   # `propagateJoinFds`
  - packages/quereus/src/planner/util/key-utils.ts   # `combineJoinKeys`, `analyzeJoinKeyCoverage`, `leftColumnsProvingRightKeys`
  - packages/quereus/src/planner/nodes/fanout-lookup-join-node.ts   # per branch
  - packages/quereus/src/planner/nodes/bloom-join-node.ts   # passes false
  - packages/quereus/src/planner/nodes/merge-join-node.ts   # passes false
  - packages/quereus/src/planner/nodes/key-set-semi-join-node.ts   # passes false
  - packages/quereus/test/logic/03.5.2-lateral-facts-hold-per-left-row.sqllogic   # new
  - packages/quereus/test/lateral-per-left-row-facts.spec.ts   # new
  - docs/optimizer-fd.md
  - docs/optimizer-joins.md
  - docs/invariants.md   # OPT-066
repro: verified
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-grouping-the-items-of-lists-by-two-columns-gives-wrong-counts`).

# What was wrong

Functional dependencies (FDs, "rows that agree on these columns agree on those") and unique keys compare pairs of rows. If a join's right side is evaluated once per left row, such a claim is proved only between rows of one evaluation. The join published it for all output rows, through the right side's FDs (`propagateJoinFds`) and through the right side's keys whenever the equi-pairs covered a left key (`combineJoinKeys`, `analyzeJoinKeyCoverage`).

# What was built

`factsHoldPerLeftRowOnly(right, left)` answers whether the right side's cross-row facts are limited to one left row. The three functions above take the answer as a **required** parameter, `rightPerLeftRow`. When it is true:

- the right side's FDs are dropped, unless the left side has at most one row;
- equi-pairs covering a left key no longer preserve the right side's keys, nor cap the row estimate at the right side's per-evaluation count. The existing product-key branch then publishes `(left key, right key)`.

Equivalence classes, constant bindings, domains, inclusion dependencies and equi-pair FDs are claims about one row and still flow.

The exemption is `isSubsetOfFixedRelation`: a table scan or seek, seen through Filter, Alias, Sort, Retrieve, or a Project whose expressions do not read the left side. Without it an index-nested-loop join loses the key of the table it seeks. Unlisted node types lose facts.

`equiPairs` on `combineJoinKeys` was optional and is now required, because a required parameter follows it. That is the only reason the existing specs changed: they pass the new arguments, and no expectation was altered.

# Difference from the ticket: non-deterministic right sides

The ticket's rule said a right side that reads nothing from the left keeps its facts. That is wrong for a non-deterministic one: a nested loop does not cache it, so it is evaluated again per left row. Before the change, `select s.id, s.r, count(*) from P cross join (select id, random() as r from V) s group by s.id, s.r` returned 3 groups of 3 where 9 groups of 1 are correct. `factsHoldPerLeftRowOnly` therefore also returns true when `right` is not deterministic. Two consequences to weigh:

- It reads `right.physical` from `JoinNode.getType()`, which also runs while the plan is being built. Nothing under `planner/building` read `.physical` directly before. No test showed a problem.
- Most of the engine's schema functions (`schema()`, `table_info()` and similar) are registered as non-deterministic, so on the right of a nested loop they now publish only the product key. No plan golden changed.

# Tests

Each was run with `factsHoldPerLeftRowOnly` forced to `false`, which is the old behaviour, to see that it fails there.

`test/logic/03.5.2-lateral-facts-hold-per-left-row.sqllogic`:

| Query | Verifies | Fails on old behaviour |
|---|---|---|
| `json_each`, grouped by value and id | the reported bug | yes |
| `json_tree`, same | the other built-in | yes |
| lateral `limit 1` | a per-left-row "one row" fact | yes |
| lateral `group by` | a per-left-row group key | yes |
| lateral projection reading the left row over a stored table | the Project condition of the exemption | yes |
| `random()` right side | the non-deterministic case; also fails if only that check is removed | yes |

`test/lateral-per-left-row-facts.spec.ts` (function `items` with a declared key):

| Test | Verifies | Fails on old behaviour |
|---|---|---|
| groups by every column | FD leak | yes |
| orders by the columns after the declared key | FD leak through sort-key pruning | yes |
| keeps distinct when the condition covers the left key | key leak | yes |
| materialized view keyed on left key plus declared key | the composite key is not lost | no, it guards against dropping too much |
| index-nested-loop join keeps the seeked table's key | the exemption; asserts the plan has the seek | no; fails when the exemption is removed |

No `order by` over a built-in was added to the logic file; the `items` spec covers that path.

# Validation

- Engine suite, run as four parallel shards plus `performance-sentinels` alone: 11,477 passing, 23 pending, 0 failing. No plan golden changed.
- `logic.spec.ts` in store mode, all 408 files: 401 passing, 7 pending, 0 failing. The other specs were not run in store mode.
- The other workspaces' tests, `test:scripts`, the engine lint, the engine typecheck, the library build, `docs:check` and `bench:gate` all pass. The UI bundles were not rebuilt, and the fork/context/repr/columns strict modes were not run.

Also checked by hand and correct both before and after: a lateral over a stored table filtered by `id = (select max(tid) …)`, `id = (select P.id)`, `id = P.id + 0`, `id in (P.id)`, and a `left join lateral`.

# Worth a reviewer's attention

- The exemption depends on Filter and index-seek nodes never turning a left-row value into an "at most one row" fact. The comment on `isSubsetOfFixedRelation` names the two places that ensure it, but nothing enforces it.
- `docs/invariants.md` was exactly at its 12,000-word cap. To fit OPT-066 the wording of OPT-001, OPT-040, OPT-064 and OPT-065 was tightened, with no rule intended to change; please check that. It is now 3 words under. `blocked/invariant-register-outgrows-word-cap` tracks the cap itself.
- `docs/optimizer-fd.md` is 31 words under the same cap. Two explanations were shortened there: why guarded FDs are downgraded, and why kind-aware readers do not read them as keys.
- The semi-join row cap in `analyzeJoinKeyCoverage` still uses the right side's per-evaluation row count. That affects an estimate, not an answer, and is the same class as `backlog/bug-index-nested-loop-join-reports-one-lookup-as-its-row-count`, so it was left alone.
