description: A prepared query that the engine silently answers from a materialized view keeps using that view after the view is dropped, and then fails with an internal storage error; it should re-plan and answer from the source table.
architecture: docs/mv-query-rewrite.md
files:
  - packages/quereus/src/core/statement.ts                                        # compile(): dependency tracking and the schema-change listener
  - packages/quereus/src/planner/analysis/relation-key.ts                         # collectTableReferences — walks a whole plan, scalar subqueries included
  - packages/quereus/src/planner/planning-context.ts                              # BuildTimeDependencyTracker.recordDependency
  - packages/quereus/src/planner/rules/cache/rule-materialized-view-rewrite.ts    # where the optimizer swaps the view's table in
  - packages/quereus/test/plan/materialized-view-rewrite-plan.spec.ts
  - docs/mv-query-rewrite.md
difficulty: easy
repro: verified
----

# A prepared query follows a view the optimizer chose

## The defect

`Statement.compile` records the schema objects a plan depends on while it *builds* the plan from SQL. The optimizer then may replace a query over table `t` with a scan of a materialized view that already holds the answer (the read-side rewrite, `rule-materialized-view-rewrite.ts`). The view's name was never in the SQL, so no dependency on it is recorded, and the statement's schema-change listener ignores every event that names only the view.

Reproduced on 2026-12-24: table `t` with 200 rows, `create materialized view a as select g, sum(v) as s from t group by g`, a prepared `select g, sum(v) as s from t group by g`. The compiled plan reads `a`. After `drop materialized view a` the cached plan is still in place, and the next run fails with `Module 'memory' connect failed for table 'a': Memory table definition for 'a' not found. Cannot connect.` The same probe showed that `markMaterializedViewStale(a)`, which announces a `table_modified` for `a`, does not drop the plan either.

The ticket `feat-a-host-can-mark-a-materialized-view-behind-its-sources` depends on this: a view marked behind must stop answering cached plans the optimizer pointed at it.

## The change

After `optimizer.optimize(...)` in `Statement.compile`, record a `'table'` dependency for every table the *optimized* plan reads, in addition to the build-time ones, using the stored `schemaName` / `name` of each `TableReferenceNode`'s schema. `collectTableReferences` already does the walk, including references under scalar subqueries. The tracker is a set, so tables recorded at build time are not duplicated. The existing listener then matches events that name the view; it needs no change.

Do this before `planTableKeys` and `reportedSizes` are derived from the dependencies, so size drift of the view that is actually being read can also trigger a re-plan. Fix the whole class here (any table the optimizer introduces) rather than special-casing the rewrite rule.

Build-time dependencies must all stay, including those the optimizer removed from the plan (an eliminated join still has to re-plan when its foreign key changes).

## Edge cases & interactions

- **View dropped, then the query runs again**: re-plans over the source and returns the source's current rows. *Test (the reproduction).*
- **View marked stale by an event that names only the view**: the cached plan is dropped, and the re-plan declines the stale view. *Same test file, second case, asserting on the plan's table references.*
- **Listener set up only when there are dependencies** (`hasAnyDependencies`): record before that check. *Inspection.*
- **Zero-table plans** (`select 1`): still no listener. *Inspection.*
- **`getAnalysisPlan`** is separate and is not cached; leave it alone. *Inspection.*
- **Other holders of compiled plans.** `AssertionEvaluator` drops its plans on any table event, so it is not affected. Derived-row validators (`core/derived-row-validator.ts`) also collect dependencies at build time only; check whether their plans can be rewritten onto a view, and if so give `dependencyTables` the same treatment. *Inspection; record the finding in the handoff.*

## TODO

- Write the reproduction in `test/plan/materialized-view-rewrite-plan.spec.ts` and see it fail.
- Record the optimized plan's tables as dependencies in `Statement.compile`.
- Check the derived-row validators as described above.
- State in `docs/mv-query-rewrite.md` that a cached plan depends on the view it was rewritten to.
- `yarn workspace @quereus/quereus run lint`, `yarn test`, `yarn docs:check`.
