description: When a maintained table's or assertion's source key column reads as nullable, the per-key maintenance query used a NULL-safe filter that no storage module can turn into an index lookup, so every source write scanned the whole source table. A second, plain-equality version is now compiled and used whenever the changed key has no NULL in it; review that change.
architecture: docs/mv-maintenance.md#prefix-delete-single-source-lateral-tvf-fan-out-shape
files: packages/quereus/src/planner/analysis/key-filter.ts, packages/quereus/src/core/database-materialized-views-plan-builders.ts, packages/quereus/src/core/database-materialized-views-plans.ts, packages/quereus/src/core/database-materialized-views-apply.ts, packages/quereus/src/core/database-assertions.ts, packages/quereus/test/incremental/maintenance-cost.spec.ts, packages/quereus/test/logic/53.6-materialized-view-nullable-group-key.sqllogic, docs/incremental-maintenance.md, docs/mv-maintenance.md, docs/optimizer-assertions.md
----

Reported from SiteCAD: a `prefix-delete` maintained table over `Entity` on the lamina module took 438–465 ms per one-row update at 20,000 rows while lamina reported `Entity.id`'s NOT NULL as unverified, vs 6–17 ms once verified. Same thing was reachable on the memory module with a grouped body over a nullable, indexed group column.

## What changed

A *residual* is the maintained body (or an assertion's violation query) with a key filter injected on one source table reference, parameterized `:pk0..` / `:gk0..`, compiled once and run per changed key tuple. For a nullable key column the filter was `(col is null and :p is null) or col = :p`, which `constraint-extractor` cannot push (the `:p is null` branch names no column), so the residual scanned.

Now (`planner/analysis/key-filter.ts`):

- `KeyedResidual<T> { seek: T; nullKey?: T }` — the residual in each form.
- `injectKeyFilterVariants(block, relKey, keyColumns, prefix)` builds the **seek** form (`col = :p_i` on every key column, whatever its nullability) and, only when some key column on the target reference reads nullable, the **null-key** form (today's NULL-safe form). Returns `null` when the target was not found or there are no key columns (same detection as before: rewritten === original).
- `selectResidualVariant(residual, keyTuple)` — seek unless the tuple has a NULL component and a null-key form exists. Carries the tripwire `NOTE:` about per-null-pattern variants.
- The old exported `injectKeyFilter` is now the internal helper taking a `KeyFilterSpec` with `nullSafe`.

Consumers:

- **MV / maintained tables** (`database-materialized-views-plan-builders.ts`): `compileResidual` compiles both forms through a new shared `compileOverSources` (optimize with the read-side MV rewrite suppressed + emit, also used by `compileWholeBodyScheduler` now). `CompiledResidual.schedulers: KeyedResidual<Scheduler>`; `cost` is the **seek** form's cost (stamped into `sourceStats.residualExecutionCost`). Double-compile `NOTE:` added there. The plan fields `residualScheduler`, `lookupResidualScheduler`, `lookupMembershipResidualScheduler` (`database-materialized-views-plans.ts`) keep their names but are typed `KeyedResidual<Scheduler>` — I did not rename them, to avoid churn (one test in `maintenance-equivalence.spec.ts` reads `lookupMembershipResidualScheduler` by name).
- `runResidual` (`database-materialized-views-apply.ts`) takes the `KeyedResidual<Scheduler>` and selects per tuple; its four callers (forward, lookup, lookup membership, prefix-delete) are unchanged in shape, so dispatch lives in one place. The delta-aggregate fallback and the REPLACE-eviction cold path both go through `runResidual`.
- **Assertions** (`database-assertions.ts`): `ResidualArtifacts.schedulers: KeyedResidual<Scheduler>` (the unread `instruction` field is dropped); the pre-compile loop compiles each form via a new `compileResidualScheduler`; `executeResidualPerTuple` selects per tuple. When `injectKeyFilterVariants` returns `null` the loop compiles the unfiltered `analyzed` plan as the seek form — exactly the previous behaviour (it used to compile the unchanged block). Double-compile `NOTE:` added there too.

Docs: `docs/incremental-maintenance.md` step 4 (and the code sketch / two `injectKeyFilter(...)` mentions), `docs/mv-maintenance.md` § residual-recompute (seek + null-key forms, per-tuple choice, cost is the seek's) and § prefix-delete, `docs/optimizer-assertions.md` (stale pointer to `database-assertions.ts`). Remaining doc/comment mentions of `injectKeyFilter` were renamed to `injectKeyFilterVariants`.

## Tests added

- `test/incremental/maintenance-cost.spec.ts` — "costs a nullable indexed group key as a seek, the same as a NOT NULL one": two 1000-row sources differing only in `cat` nullability, each indexed on `cat`, each with `select cat, count(*) as n … group by cat` maintained; asserts equal `sourceStats.residualExecutionCost`. Confirmed failing with the seek form forced NULL-safe (1601.29 vs 602.05).
- `test/logic/53.6-materialized-view-nullable-group-key.sqllogic` (new file, declares `requires-capability: standalone-index-ddl`) — grouped body over a nullable indexed `k` (HAVING keeps it on the residual arm, off delta-aggregate): insert into NULL and non-NULL groups, move a row into the NULL group and back, delete the NULL group's last rows; compares against the body run directly. Confirmed failing (NULL group missing after the update) with NULL tuples forced to the seek form.
  - Why a new file rather than a section of `53-materialized-views-rowtime.sqllogic` as the ticket suggested: `create index` requires the file to declare `standalone-index-ddl`, and declaring it on the 1,600-line rowtime file would make any backend without index DDL skip all of it. No existing case covered a NULL group key on a maintained aggregate (default column nullability is NOT NULL, so section 22's `k integer` is NOT NULL).

No assertion-specific test (shared `injectKeyFilterVariants` / `selectResidualVariant`; existing assertion tests pass).

## Validation run

- `yarn build` clean; `yarn workspace @quereus/quereus run lint` clean (eslint + test tsc).
- `yarn test` — all workspaces pass (quereus: 11268 passing).
- Store leg (`QUEREUS_TEST_STORE=true`, logic files `53-materialized-views-rowtime`, `53.6-…`, `95-assertions`, `41.10.2-alter-drop-column-check-and-assertion`) — pass. Full `yarn test:store` not run.

## For the reviewer — known gaps / things to look at

- **Prefix-delete / join on a PK whose NOT NULL is unverified** (the actual SiteCAD case): not reproducible on the memory module (it verifies PK NOT NULL), so no test exercises a `'pk'` residual with a nullable key end-to-end. The code path is the same `runResidual`/`selectResidualVariant` as the grouped case; inspection only.
- **Strategy-choice shifts**: the residual cost on a nullable indexed key is now much lower, so `selectMaintenanceStrategy` / `shouldDegradeToRebuild` may now favour the residual arm where it used to degrade to rebuild. No existing test expectation changed. Worth a look whether any downstream (SiteCAD) expectations encoded the old scan cost.
- **First multi-row insert into an empty source** in the sqllogic case passed even with the dispatch sabotaged — presumably that statement crosses the degrade-to-rebuild crossover and rebuilds wholesale. The update steps are what catch a dispatch regression.
- `selectResidualVariant` treats only `null` as NULL (the `SqlValue` NULL); key tuples come from rows, which never carry `undefined`.
- A tuple with a NULL in a column declared NOT NULL runs the seek form when no column is nullable (matches nothing — no row can have it), unchanged from before.
- Plan field naming: `residualScheduler` now holds two schedulers; renaming to `residual`/`residualSchedulers` was left out to limit churn — reviewer's call.
