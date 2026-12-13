description: Reading one row by key from a view built on a stack of nested views can take tens of seconds to plan, when the same read without the key filter plans in milliseconds. One optimizer check re-walks the same part of the query plan over and over instead of asking a single question that is already answered for it.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/planner/rules/cache/rule-mutating-subquery-cache.ts   # the defect: private `containsOperationsWithSideEffects` (l.98-125)
  - packages/quereus/src/planner/framework/characteristics.ts   # `PlanNodeCharacteristics.subtreeHasSideEffects` (l.49-62) — the shared replacement
  - packages/quereus/src/planner/rules/cache/rule-nested-loop-right-cache.ts   # l.152 — the sibling rule that already uses the shared helper
  - packages/quereus/test/performance-sentinels.spec.ts   # l.137-175 — the sentinel precedent for the same bug class, to sit beside
  - docs/optimizer-rules.md   # l.28 — the one-line `ruleMutatingSubqueryCache` entry to expand
repro: verified at HEAD d204c6309 (6.2.0) — measurements below
---

# The defect

`ruleMutatingSubqueryCache` asks whether a join's right side contains a write, so it can materialize that side rather than re-running the write once per outer row. It answers with a private recursive walk, `containsOperationsWithSideEffects` (`rule-mutating-subquery-cache.ts:98-125`), which descends `node.getChildren()` and then descends `node.getRelations()` as well — the second loop labelled "preserved for compatibility". For a relational node the two lists overlap (for a join they coincide), so every relational subtree below the join is walked twice per level. Nothing short-circuits on a read-only plan: the walk returns only after draining, so a plan with no writes at all is the worst case.

This is the second instance of this exact class. The first was `planner/cache/correlation-detector.ts`, fixed by adding a per-call `seen` set; the doc comment there (`collectDefinedAttributes`, l.63-80) spells out the cost — "an undeduped walk visits each input twice per level and costs 2^depth down a join spine" — and `rule-predicate-pushdown.ts:158-168` carries the matching note on the other side of the same question.

## Measured

Instrumented HEAD with a counter in `containsOperationsWithSideEffects`, against a stack of views where each level left-joins a base table to an aggregate over the level below (the fixture is in the TODO below). One `select * from lvl<N> where id = 1`, counting node visits across the whole plan:

| N | planning time | visits |
|---|---|---|
| 1 | 41 ms | 262 |
| 2 | 15 ms | 10,438 |
| 3 | 46 ms | 336,070 |
| 4 | 1,008 ms | 10,756,294 |
| 5 | 32,073 ms | 344,203,462 |

About 32x per level, from four `ruleMutatingSubqueryCache` invocations per plan over a right side of a few dozen nodes. The original six-view SiteCAD-shaped fixture measures 7,311 ms / 94,275,632 visits for `select * from SysTotal where id = 1`, against 20 ms for `select * from SysTotal` (which plans no surviving logical `JoinNode`, so the rule never fires). A plain 14-deep equi-join spine does **not** trigger it (364 visits): the shape needs each level to both double the subtree and leave a logical `JoinNode` standing, which is what the key filter on a left-join-to-an-aggregate produces.

# The fix

`PlanNodeCharacteristics.subtreeHasSideEffects` (`framework/characteristics.ts:49-62`) is the same question, already written: an iterative `getChildren()`-only worklist that early-exits on the first side-effecting node. Twelve other rules already gate on it — including `rule-nested-loop-right-cache` (l.152), which partitions the same space as this rule (impure right sides here, pure ones there) and so should be reading the same predicate. `ruleMutatingSubqueryCache` is the lone holdout with a private walk.

**Why dropping the `getRelations()` descent is sound for this question.** The only way a `getChildren()`-only walk could miss a write is a node that reports `physical.readonly === true` yet exposes a write-bearing relational input *only* through `getRelations()`. Every node whose `getRelations()` is not a subset of its `getChildren()` today hides a `TableReferenceNode` — `InsertNode`, `DeleteNode`, `UpdateNode`, `DmlExecutorNode`, `ConstraintCheckNode`, `AddConstraintNode`, `AlterTableNode` — and a bare table reference carries no side effects, while each of those nodes except `ConstraintCheckNode` declares `readonly: false` on itself, so the walk stops at it before any descent matters. `rule-predicate-pushdown.ts:163-168` records the same survey for the adjacent question. `subtreeHasSideEffects` keeps the defensive belt its own doc comment describes (a node that fails to forward `readonly` through its `computePhysical` override — `TableFunctionCallNode` is the one node that pins `readonly: true` regardless of children) at linear cost, so prefer it over the constant-time `PlanNodeCharacteristics.hasSideEffects`.

## Verified no behaviour change

With the swap applied, `select op, detail from query_plan(...)` over the 5-level fixture is byte-identical to HEAD's output (113 plan rows, diff clean apart from the node PID in a deprecation warning), and planning drops from 32,073 ms to 55 ms. Level-by-level with the fix: 34 / 12 / 12 / 15 ms for N = 1..4, flat where HEAD is geometric. All 2,062 tests in `packages/quereus/test/optimizer/*.spec.ts` pass. `insert into dst select ... from src` still lands both rows.

# TODO

- In `rule-mutating-subquery-cache.ts`, replace `containsOperationsWithSideEffects(rightSide)` with `PlanNodeCharacteristics.subtreeHasSideEffects(rightSide)` (the module already imports `PlanNodeCharacteristics`) and delete the private helper and its doc comment. Nothing else references it.
- Leave a short `NOTE:` at the call site recording why the shared helper's `getChildren()`-only walk answers this question — the `getRelations()` descent was there deliberately ("preserved for compatibility"), and the next reader should find the survey above rather than re-add it.
- Add a planning-time sentinel beside `Correlation detection over a deep join spine` in `packages/quereus/test/performance-sentinels.spec.ts`, which guards the previous instance of this class. Build the 5-level fixture below and assert `select * from lvl5 where id = 1` plans well under 2 s — 36x headroom over the fixed 55 ms, and HEAD's 32 s trips it decisively. Follow that file's conventions: its own `this.timeout`, a generous bound, the elapsed time in the failure message.

```js
await db.exec('create table base_t (id integer primary key, p integer null, v integer) using memory');
await db.exec('create view lvl0 as select id as id, p as p, v as v from base_t');
for (let i = 1; i <= 5; i++) {
  await db.exec(`create view lvl${i} as
    select b.id as id, b.p as p, coalesce(o.n, 0) as n, o.v as v
      from base_t b left join (select l.p as p, count(*) as n, max(l.v) as v from lvl${i - 1} l where l.p is not null group by l.p) o on o.p = b.id`);
}
```

- Expand the one-line `ruleMutatingSubqueryCache` entry in `docs/optimizer-rules.md` (l.28) to say what the rule gates on: a surviving logical `JoinNode` whose right side reports a side effect under `subtreeHasSideEffects`, the same predicate its pure-side sibling `rule-nested-loop-right-cache` consults. The neighbouring entries in that file are the length to match.
- Run `yarn workspace @quereus/quereus test` and `yarn workspace @quereus/quereus run lint`.

# Downstream

Once this ships, SiteCAD withdraws its rule telling authors to write irrigation views as a grouped union to avoid this shape (SiteCAD ticket `quereus-a-key-filter-on-a-join-over-a-deep-view-takes-seconds-to-plan`).
