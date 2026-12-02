description: Over a storage module that may hold old rows missing a NOT NULL value, a logical table written over a view of a basis table was refused at deploy while the same table written over the basis table directly deployed with a warning. The deploy check now looks at every table the lens body actually reads, through views, subqueries and CTEs, and is not thrown off when the optimizer answers the body from a materialized view instead.
architecture: docs/lens-prover.md#coverage-checklist
files:
  - packages/quereus/src/schema/lens-prover.ts (`basisPermitsGrandfatheredNotNull` and its `NOTE:`; `checkTypeAndNullability`; `planLogicalBody`)
  - packages/quereus/src/vtab/capabilities.ts (`permitsGrandfatheredNotNull` helper; `columnNeverNullOnRead`; flag JSDoc)
  - packages/quereus/src/planner/analysis/relation-key.ts (`collectTableReferences` — used, unchanged)
  - packages/quereus/test/lens-row-local-null-write.spec.ts (two tests in describe `lens logical NOT NULL on a write — single-source over a grandfathered basis`)
  - docs/lens-prover.md (row *Grandfathered NOT NULL*)
  - docs/module-capabilities.md (row `getCapabilities().permitsGrandfatheredNotNullViolators`, consumer (2))
repro: verified
----
Found from Lamina's board (Lamina ticket `quereus-lens-not-null-demotion-stops-at-a-basis-view`, corpus file `52-lens-overrides.sqllogic` § 13).

## What landed

A storage module that declares `permitsGrandfatheredNotNullViolators` may hold rows lacking a value for a column declared NOT NULL, so the planner reads its columns as nullable. At `apply schema`, the lens prover reports `lens.nullability-mismatch` for a `not null` logical column whose basis-derived expression is nullable, and demotes it from a blocking error to a warning when every table the body reads belongs to a declaring module.

- `basisPermitsGrandfatheredNotNull` used to walk the body's AST `from` and gave up (strict error) on anything that was not a plain qualified table: a basis view, a subquery, a function source, a CTE name. It now builds the body into a plan **without optimization** (`planLogicalBody`), collects every table reference with `collectTableReferences`, and demotes when there is at least one and all belong to declaring modules. Views, scalar subqueries and CTEs are resolved by building.
- `checkTypeAndNullability` computes that answer lazily, only when a column actually mismatches, so the extra plan build costs nothing for a lens with no mismatch.
- `permitsGrandfatheredNotNull(module)` in `vtab/capabilities.ts` is the only read of the flag; `columnNeverNullOnRead` and the prover both use it.
- Docs and the flag's JSDoc say the tables are those of the built body before optimization.

## Review findings

**Diff read first** (`ticket(implement): bug-lens-not-null-demotion-stops-at-basis-view`), then the handoff.

- **Major, fixed inline — the verdict depended on the optimizer.** The implementation read table references off the optimized plan (`ctx.root`). The materialized-view rewrite can replace a declaring basis scan with the MV's backing table, which lives on another module and whose columns are nullable only because the declarant's were (backing `notNull` copies the body's nullability, `materialized-view-helpers.ts`). Reproduced: basis `CarCore` on the declaring module, lens body `select speed, count(*) as n from main.CarCore group by speed`; deploys with an advisory, but after `create materialized view S as <same body>` the optimized body scans `main.S` and the deploy was **blocked**. Fixed by reading the logical plan (`planLogicalBody`, already used by the round-trip check). New test `a covering materialized view does not undo the demotion…` pins it (failed before the fix with the blocked deploy, passes after).
- **Interaction with an in-flight ticket.** `declared-vs-verified-lens-prover-reads-column-state` plans to read a per-column "declared but unverified" mark off `ctx.root`'s output type; the same MV rewrite would strip it. Appended an edge-case arm to that ticket rather than filing a new one.
- **Optimizer-eliminated tables** (handoff gap 2): no longer applies — the logical plan keeps every table the body names, so an unused left-joined non-declaring table now keeps the error. That is the conservative direction and matches the old AST behavior.
- **Widened demotion for function sources / computed expressions** (handoff gap 1): accepted by the original ticket's rule ("every basis table the body reads"); recorded in the function's existing `NOTE:` tripwire. Left as is.
- **CTE shadow case** (handoff gap 3): building resolves a body-local CTE to what it reads, so it is judged by those tables. Not separately tested; the logic is the generic plan walk, and a test would restate `collectTableReferences`.
- **Tests:** the implementer's basis-view test is a genuine reproduction (advisory over a declaring view, error once a non-declaring table joins) — kept. Added the one MV test above. Nothing cut.
- **DRY / single source:** the flag is read in exactly one place now (grep of `permitsGrandfatheredNotNullViolators` over `src`). Good.
- **Error handling:** a body that fails to build logically logs and keeps the strict error — the same graceful degradation as the other plan-derived checks.
- **Performance:** the second plan build happens only on a nullability mismatch (lazy); no measurement needed for the common path.
- **Source hygiene:** `lens-prover.ts` is 2,548 lines (`wc -l`); pre-existing, and already the subject of open work on the board — not addressed here.
- **Docs:** `docs/lens-prover.md` and `docs/module-capabilities.md` rows and the `ModuleCapabilities` JSDoc updated to say "before optimization". `invariants.md` untouched.
- **Validation:** `yarn lint` (packages/quereus) clean; `yarn docs:check` OK; `yarn test` (packages/quereus) 11,214 passing, 23 pending, 0 failing. `yarn test:store` was run by the implementer (green) and not re-run: the review change is planner-side and module-agnostic.
