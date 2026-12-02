description: Over a storage module that may hold old rows missing a NOT NULL value, a logical table written over a basis table deploys with a warning, but the same logical table written over a view of that basis table is refused. The deploy check looks only at tables named directly in the lens body; it should look at every table the body actually reads.
architecture: docs/lens-prover.md#coverage-checklist
files:
  - packages/quereus/src/schema/lens-prover.ts (`basisPermitsGrandfatheredNotNull` ~447-473 and its `NOTE:`; `checkTypeAndNullability` ~485; `ProveContext.root`)
  - packages/quereus/src/planner/analysis/relation-key.ts (`collectTableReferences` — walks every plan child, scalar subqueries included)
  - packages/quereus/src/vtab/capabilities.ts (`columnNeverNullOnRead` ~228; the `permitsGrandfatheredNotNullViolators` JSDoc ~160-183)
  - packages/quereus/test/lens-row-local-null-write.spec.ts (`GrandfatheredMemoryModule`; describe `lens logical NOT NULL on a write — single-source over a grandfathered basis`, test at ~668)
  - docs/lens-prover.md (row *Grandfathered NOT NULL*, ~line 44)
  - docs/module-capabilities.md (row `getCapabilities().permitsGrandfatheredNotNullViolators`, ~line 59)
repro: verified
----
Found from Lamina's board during its move to Quereus 5.8.0 (Lamina ticket `quereus-lens-not-null-demotion-stops-at-a-basis-view`; Lamina meets it in corpus file `52-lens-overrides.sqllogic` § 13). Reproduced on the bare engine.

## Background

A storage module may declare the capability `permitsGrandfatheredNotNullViolators`: its stored rows may lack a value for a column declared NOT NULL (rows kept through a schema change, or replicated from a peer at an older schema). The planner therefore reads every column of that module's tables as nullable (`columnNeverNullOnRead`, `vtab/capabilities.ts`). At `apply schema`, the lens prover (`schema/lens-prover.ts`, `checkTypeAndNullability`) reports `lens.nullability-mismatch` for a `not null` logical column whose basis-derived expression is nullable; it demotes that error to a warning-severity advisory when every basis table the lens body reads belongs to a declaring module. docs/module-capabilities.md and docs/lens-prover.md already state the rule as "every basis table the compiled body reads". The code checks less than that.

## Reproduction (verified 2026-12-01 at v5.8.0)

`GrandfatheredMemoryModule` is the memory module with `permitsGrandfatheredNotNullViolators: true` (as in `test/lens-row-local-null-write.spec.ts`):

```sql
-- db.registerModule('gfmem', new GrandfatheredMemoryModule())
create table CarCore (id integer primary key, speed integer) using gfmem;
create view CarV as select id, speed from main.CarCore;
declare logical schema vapp { table Car { id integer primary key, speed integer } }
  declare lens for vapp over main { view Car as select id, speed from CarV };
apply schema vapp;
-- expected: deploys; the report carries two lens.nullability-mismatch advisories (Car.id, Car.speed)
-- actual:   lens: deploy of logical schema 'vapp' blocked by 2 error(s):
--            - [lens.nullability-mismatch] … 'Car.id' is declared NOT NULL but its basis-derived expression is nullable and no default supplies a value
--            - [lens.nullability-mismatch] … 'Car.speed' …
```

With `from main.CarCore` instead of `from CarV`, the same deploy succeeds with the two advisories.

## Cause

`basisPermitsGrandfatheredNotNull` walks the compiled body's AST `from`: a `join` recurses, a `table` node is looked up with `getTable`, anything else returns false. `CarV` is a `table` node naming a view, `getTable` finds no table, and the walk answers false, so the error stays an error. The same AST walk is also why a body-local CTE name, or a subquery in `from`, is treated as "unclear": the walk cannot see what they read.

The code site that must change is that one function. The planned body is already at hand (`ProveContext.root`, from `planBody`), and planning has resolved every view, subquery and CTE in it down to the `TableReferenceNode`s that actually supply rows — the same nodes whose read types made the expression nullable in the first place.

## Fix

Decide the demotion from the planned body instead of the AST: collect every `TableReferenceNode` in `ctx.root` with `collectTableReferences` (`planner/analysis/relation-key.ts`, which also descends into scalar subqueries), and demote iff there is at least one and every one's module declares the capability. Verified with a throwaway script at v5.8.0: the body `select id, speed from main.CarV` yields exactly `CarCore` (declaring module); a view whose select list carries a scalar subquery over a memory table yields both tables (stays strict); a body reading only a CTE named like a basis table yields no table (stays strict).

### Design constraints

- Use the planned body (`ctx.root`) and `collectTableReferences`; do not recurse through view ASTs by hand (that would re-implement name resolution — schema paths, CTE shadowing, `select *` — that the planner already did).
- Read the module from `TableReferenceNode.vtabModule`, the same module `tableColumnReadType` typed the column with, so "nullable because the module permits grandfathered NULLs" and "demote because the module permits them" cannot disagree.
- Put the module-flag read in one named helper in `vtab/capabilities.ts` (for example `permitsGrandfatheredNotNull(module)`), and have both `columnNeverNullOnRead` and the prover call it. Do not add another inline `getCapabilities?.().permitsGrandfatheredNotNullViolators` read.
- Keep the demotion per body, as today; do not make it per column in this ticket. Update the existing `NOTE:` above the function so it describes the planned-body walk (its per-column tripwire still stands).
- No new invariant entry: docs/invariants.md is 13 words from its 12,000-word cap and this changes no invariant.

### How this relates to the planned per-constraint NOT NULL state

A larger change is being planned that replaces the module-wide flag with per-constraint state and three nullability states (declared and verified / declared but unverified / nullable). This fix is written to survive it. It adds no module-level special case: it removes the AST special-casing (view node, CTE shadow, opaque subquery) in favour of the planner's own resolution of what the body reads, and it leaves exactly one place that consults the module flag — the helper above. When the per-constraint change lands, that helper's question becomes "is this column's NOT NULL declared but unverified", answered per column; if that change carries the state on derived column types, the prover can read it off `ctx.root`'s output columns directly and this function retires along with the per-body demotion. Neither path needs the AST walk back.

## Edge cases & interactions

- **Basis view over a declaring table** — demoted (the reproduction test).
- **Basis view that also reads a non-declaring table** (a join or a scalar subquery over a memory table) — strict error, because one table read is not a declarant. Verified by the second assertion in the reproduction test.
- **Body-local CTE shadowing a basis table name** — the plan holds no basis table reference for it; if it reads no table at all the answer is false (strict), matching today's conservative rule. By inspection; the scratch run above confirmed `collectTableReferences` returns nothing for it.
- **Subquery in `from`, or a function source** — now judged by the tables it reads rather than refused outright. This is the documented rule ("every basis table the body reads"); by inspection.
- **Body that failed to plan** (`ctx.root` undefined) — `checkTypeAndNullability` already returns before this is consulted; unchanged.
- **Body reading no table** (constant select) — false, as today (`sawAny`). By inspection.
- **Basis materialized view** — read through its backing table, so the answer follows the backing table's module. Same as for any other table reference; by inspection.
- **Decomposition body** (Lamina's per-column members, outer-joined optional members) — every member is a table reference of the declaring module, so the result is unchanged from today. Covered by the existing decomposition-over-grandfathered-basis tests in `test/lens-row-local-null-write.spec.ts` (describe at ~475) still passing.
- **Write side** — the demotion is read-side only; writes through the lens still enforce the logical NOT NULL. Unchanged; the existing write tests in the same file cover it.
- **Native modules** (memory, store) never declare the flag, so the conformance suite's behaviour is unchanged; `yarn test` confirms.

## Test

One new test — the reproduction — in `test/lens-row-local-null-write.spec.ts`, in describe `lens logical NOT NULL on a write — single-source over a grandfathered basis`, beside the test at ~668 that pins the table-direct form:

- Arrange the SQL above. Expect `apply schema vapp` to succeed and `db.declaredSchemaManager.getDeployedLensReport('vapp').warnings` to contain `lens.nullability-mismatch` with `site.column` `id` and with `site.column` `speed`.
- Second assertion, same test, fresh logical schema: a basis view `CarM as select c.id, m.n as speed from main.CarCore c join main.M m on m.id = c.id` with `M (id integer primary key, n integer null)` on the plain memory module, and a lens `view Car as select id, speed from CarM` with `speed integer` (NOT NULL) — expect `apply schema` to throw matching `/lens\.nullability-mismatch/`.

Fails before the fix on the first assertion (deploy blocked); passes after.

## Docs

- docs/lens-prover.md, row *Grandfathered NOT NULL*: "over a basis whose every module declares" → say every basis table the body reads, through basis views and subqueries.
- docs/module-capabilities.md, the `permitsGrandfatheredNotNullViolators` row, consumer (2): add that the tables are those the planned body reads (basis views and subqueries resolved).
- `vtab/capabilities.ts` JSDoc on the flag ("checked against every basis table the compiled body reads"): same clarification.
- Run `yarn docs:check`.

## TODO

- Add the module-flag helper in `vtab/capabilities.ts`; route `columnNeverNullOnRead` through it.
- Rewrite `basisPermitsGrandfatheredNotNull(ctx)` over `collectTableReferences(ctx.root)` using `TableReferenceNode.vtabModule` and the helper; update its JSDoc and `NOTE:`.
- Add the reproduction test; confirm it fails before and passes after.
- Update the three doc sites; `yarn docs:check`.
- `yarn lint`, `yarn test` (packages/quereus), and `yarn test:store` for the store path of the lens suites.
