description: Over a storage module that may hold old rows missing a NOT NULL value, a logical table written over a view of a basis table was refused at deploy while the same table written over the basis table directly deployed with a warning. The deploy check now looks at every table the lens body actually reads, through views, subqueries and CTEs.
architecture: docs/lens-prover.md#coverage-checklist
files:
  - packages/quereus/src/schema/lens-prover.ts (`basisPermitsGrandfatheredNotNull` ~447-470 and its `NOTE:`; `checkTypeAndNullability` JSDoc)
  - packages/quereus/src/vtab/capabilities.ts (new `permitsGrandfatheredNotNull` helper; `columnNeverNullOnRead` routed through it; flag JSDoc)
  - packages/quereus/src/planner/analysis/relation-key.ts (`collectTableReferences` — used, unchanged)
  - packages/quereus/test/lens-row-local-null-write.spec.ts (new test in describe `lens logical NOT NULL on a write — single-source over a grandfathered basis`)
  - docs/lens-prover.md (row *Grandfathered NOT NULL*)
  - docs/module-capabilities.md (row `getCapabilities().permitsGrandfatheredNotNullViolators`, consumer (2))
repro: verified
----
Found from Lamina's board (Lamina ticket `quereus-lens-not-null-demotion-stops-at-a-basis-view`, corpus file `52-lens-overrides.sqllogic` § 13).

## Background

A storage module that declares `permitsGrandfatheredNotNullViolators` may hold rows lacking a value for a column declared NOT NULL, so the planner reads all its columns as nullable. At `apply schema`, the lens prover reports `lens.nullability-mismatch` for a `not null` logical column whose basis-derived expression is nullable, and demotes it from a blocking error to a warning-severity advisory when every table the body reads belongs to a declaring module.

## What changed

- `basisPermitsGrandfatheredNotNull(ctx)` used to walk the compiled body's AST `from`: a join recursed, a `table` node was looked up with `getTable`, and anything else (a view name, a subquery, a function source, an unqualified CTE name) answered false, so the error stayed blocking. It now collects every `TableReferenceNode` from the planned body (`ctx.root`) with `collectTableReferences` and demotes iff there is at least one and every reference's `vtabModule` declares the flag. `collectTableReferences` descends `getChildren()`, so scalar subqueries, CTE references (`CTEReferenceNode` exposes its CTE plan as a child) and access/retrieve/remote-query nodes are all seen.
- New helper `permitsGrandfatheredNotNull(module)` in `vtab/capabilities.ts` is now the only read of the flag; `columnNeverNullOnRead` and the prover both call it. The module the prover checks is the same `TableReferenceNode.vtabModule` that `tableColumnReadType` typed the column with, so the "nullable" and "demoted" answers come from one source.
- The `NOTE:` above the function now describes the planned-body walk and extends its per-column tripwire (see gaps below).
- Docs: the two table rows and the flag's JSDoc say the tables are those of the planned body, with basis views, subqueries and CTEs resolved.

## Use cases to validate

- **Basis view over a declaring table** (`create view CarV as select id, speed from main.CarCore` on the grandfathering module; lens `view Car as select id, speed from CarV`) — deploys; the report carries `lens.nullability-mismatch` advisories for `Car.id` and `Car.speed`. Previously blocked.
- **Basis view joining a non-declaring table** (`CarM` joins `main.M` on the plain memory module) — strict error, because one table read is not a declarant.
- **Table-direct body** — unchanged; covered by the existing test at ~668.
- **Decomposition bodies** (outer-joined per-column members, all on the declaring module) — unchanged; the existing describe at ~475 passes.
- **Body reading no table** (constant select) or a body that failed to plan — strict / skipped, as before.
- **Write side** — unchanged; writes through the lens still enforce the logical NOT NULL (existing write tests pass).

## Tests

- `lens-row-local-null-write.spec.ts` › `a lens over a basis VIEW is demoted by the tables the view reads: advisory over a declaring table, strict once a non-declaring table joins` — the reproduction. First half: deploy over `CarV` succeeds with advisories on `id` and `speed` (failed before the fix with "deploy … blocked by 2 error(s)"). Second half: deploy over the mixed-module view `CarM` throws `lens.nullability-mismatch` (pins that a non-declaring table in a view keeps it strict).

## Validation run

- `yarn lint` (packages/quereus): clean.
- `yarn docs:check`: OK (invariants.md still at 11,987 words; nothing added there).
- `yarn test` (packages/quereus): 11,213 passing, 23 pending, 0 failing.
- `yarn test:store` (packages/quereus): 11,206 passing, 30 pending, 0 failing.

## Known gaps / judgment calls for the reviewer

- **Widened demotion, accepted by the ticket.** A subquery in `from` or a table-valued function source used to force the strict error; now only the tables read count. A body over declaring tables that also joins a table-valued function (e.g. `json_each`) has its function-derived nullable columns demoted too, because a function source is not a table reference. This is the documented rule ("every basis table the body reads") and the same coarseness the per-body demotion already had for computed expressions like `nullif(speed, 0)`; I recorded both in the function's `NOTE:` tripwire rather than adding special cases. No test pins the function-source case.
- **Optimizer-eliminated tables.** `ctx.root` is the optimized plan, so a table the optimizer removes (e.g. an unused left-joined table) is not counted. Such a table contributes no output column, so its module cannot have made an output nullable; I judged this correct but did not test it.
- **CTE shadow case** (a body-local CTE named like a basis table) is now judged by what the CTE reads instead of being refused outright. Verified only by inspection that `CTEReferenceNode.getChildren()` exposes the CTE plan; no new test.
- The demotion stays per body, as the ticket required; the per-constraint NOT NULL state work planned elsewhere is expected to replace the helper's question with a per-column one.
