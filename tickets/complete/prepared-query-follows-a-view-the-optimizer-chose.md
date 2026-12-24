description: Prepared queries, constraint checks and assertions that the engine silently answers from a materialized view now re-plan when that view is dropped, renamed, detached or marked stale, instead of failing or giving a wrong answer.
architecture: docs/mv-query-rewrite.md
files:
  - packages/quereus/src/planner/analysis/plan-table-dependencies.ts
  - packages/quereus/src/planner/analysis/relation-key.ts
  - packages/quereus/src/planner/planning-context.ts
  - packages/quereus/src/core/statement.ts
  - packages/quereus/src/core/derived-row-validator.ts
  - packages/quereus/src/core/database-materialized-views.ts
  - packages/quereus/src/core/database-assertions.ts
  - packages/quereus/test/plan/materialized-view-rewrite-plan.spec.ts
  - packages/quereus/test/plan/view-dependency-invalidation.spec.ts
  - packages/quereus/test/maintained-table-declared-constraints.spec.ts
  - docs/mv-query-rewrite.md
  - docs/mv-constraints.md
  - docs/materialized-views.md
  - docs/invariants.md
  - docs/runtime.md
----

# A prepared query follows a view the optimizer chose

The optimizer can answer a query from a materialized view the SQL never names. `recordTablesRead` now records a dependency on every table the optimized plan reads, both in `Statement.compile` and when a maintained table's constraint checks are compiled, so events that name only the view discard the plan. Build-time dependencies are all kept.

## Review findings

Read: the implement diff, `Statement.compile` and its listener, the dependency tracker, the maintenance manager's and the assertion evaluator's schema listeners, every caller of `optimizer.optimize`, the event emitters for detach / re-attach / rename, and the touched docs. Suspicions were run as temporary probes, since removed.

**Fixed in this pass** (each of the first four was reproduced before the fix)

- *Constraint check after `alter table <view> drop maintained`*: detaching fires only `materialized_view_removed`, which the validator rebuild ignored. The CHECK kept reading the detached table, which no longer follows its source, and accepted a row it should reject. The manager now rebuilds dependent validators on `materialized_view_removed` and `materialized_view_modified`.
- *Constraint check after renaming the view*: the table event carries only the new name, so the next write failed with the internal `connect failed for table 'a'` error. Same fix.
- *Assertion after `drop maintained`*: the implement handoff left assertions alone on the original ticket's claim that any table event discards them. Detaching fires no table event, so the assertion kept watching the detached table and a violating insert was accepted. The assertion evaluator now also discards plans on those two events. This defect predates the implement change.
- *Object names containing a colon*: the dependency tracker joined its fields with `:` and split them back, so a plan over a table named `"x:y"` was never invalidated. The tracker now stores the dependency itself. Also predates the change.
- *Repeated walks of shared subtrees*: `collectTableReferences`, newly called on every compile, walked a chain of CTEs that each read the previous one twice 2^depth times. It now visits each node once. At depth 16 the walk went from about 26-45 ms to under 0.1 ms; the rest of that compile (about 0.6 s) is unchanged.
- *Docs*: `mv-query-rewrite.md`, `mv-constraints.md`, `materialized-views.md` and invariant MV-018 now cover detaching and assertions.

**Tests**: the validator case is now run for drop, detach and rename; one test each was added for the detached assertion and the colon name. No implementer test was cut.

**Checked, no defect**: `Database.watch` scopes name the source table, not the view, and still fire after the view is dropped or detached. Re-attaching the view with a different body left the CHECK correct even before the fix. The maintenance plan builders suppress the rewrite. One-shot `exec` plans are not cached. Dependency names use the catalog's stored spelling, as events do.

**Tickets filed**: none; every finding was fixed here. **Tripwires**: none added; the existing `NOTE:` on `collectTableReferences` about re-walking per call still applies.

**Accepted as is**: size drift of a substituted view can trigger a re-plan (intended by the ticket, no dedicated test). After a view is dropped, a plan stays on the source even if an equivalent view is created later; answers are correct, possibly slower.

## Validation

`yarn test` (all workspaces), the engine lint with its test type check, and `yarn docs:check` pass. The only edit after the full test run started was one word in `docs/invariants.md`. Not run: `yarn test:store`, `yarn build`.
