description: A prepared query that the engine silently answers from a materialized view now re-plans when that view is dropped or marked stale, instead of failing with an internal storage error; the same fix covers constraint checks on maintained tables.
architecture: docs/mv-query-rewrite.md
files:
  - packages/quereus/src/planner/analysis/plan-table-dependencies.ts              # new: recordTablesRead
  - packages/quereus/src/core/statement.ts                                        # compile() calls it right after optimize
  - packages/quereus/src/core/derived-row-validator.ts                            # compileDerivedRowCheck calls it; feeds dependencyTables
  - packages/quereus/test/plan/materialized-view-rewrite-plan.spec.ts
  - packages/quereus/test/maintained-table-declared-constraints.spec.ts
  - docs/mv-query-rewrite.md
  - docs/mv-constraints.md
  - docs/invariants.md                                                            # MV-018
  - docs/runtime.md
difficulty: easy
repro: verified
----

# A prepared query follows a view the optimizer chose

## What was wrong

A plan's schema dependencies were recorded only while names were resolved. When the optimizer then answered the query from a materialized view the SQL never named, nothing recorded that view, so events naming only the view left the cached plan in place.

## What changed

`recordTablesRead(optimized, dependencies)` adds a `table` dependency for every `TableReferenceNode` in the optimized plan. Build-time dependencies are all kept. It is called from two places:

- **`Statement.compile`**, straight after `optimize`, so `planTableKeys`, `reportedSizes` and the `hasAnyDependencies` check all see the added tables. The listener is unchanged.
- **`compileDerivedRowCheck`** in the derived-row validator. The ticket asked whether these plans can be rewritten onto a view: **they can**. A probe with `check ((select sum(v) from t) > 0)` and one with `check (exists (select g, sum(v) from t group by g))` both failed with the same `connect failed for table 'a'` error on the next source write after the view was dropped. The view now appears in `dependencyTables`, so the existing rebuild path handles it. Two probes with a subquery correlated on the row (`where t.g = k`) were not rewritten and did not fail.

Other callers of `optimizer.optimize`: the two materialized-view maintenance plan builders suppress the rewrite, so they cannot be affected. `AssertionEvaluator` was left alone, on the ticket's statement that it drops its plans on any table event; I did not re-verify that. `getAnalysisPlan` was left alone as the ticket asks.

## Tests added

- `materialized-view-rewrite-plan.spec.ts`, "dropping the view re-plans over the source and returns its current rows": the reproduction; failed before the fix.
- Same file, "an event naming only the view drops the plan, and the stale view is declined": asserts on the plan's table references; failed before the fix.
- `maintained-table-declared-constraints.spec.ts`, "dropping the view leaves the CHECK validating against its source": the validator case, both a conforming and a violating write. The spec was written after the fix; the failure before it was seen with an equivalent temporary probe.

## Validation

All engine specs, all other workspaces' tests, `yarn test:scripts`, the engine's lint (with its test type check) and `yarn docs:check` pass. The parts of `yarn test` were run as separate concurrent processes rather than through the one command. Not run: `yarn test:store`, `yarn build`.

## For the reviewer

- Behaviour change: size drift of a substituted view can now trigger a re-plan. This is intended by the ticket and has no test of its own.
- After the view is dropped, a rebuilt plan stays on the source even if an equivalent view is created later, until something else invalidates it. The answer is correct, only possibly slower; plans that never had a view already behaved this way.
- `docs/invariants.md` is at or within a few words of its 12000-word cap, which is why the MV-018 wording is terse.
