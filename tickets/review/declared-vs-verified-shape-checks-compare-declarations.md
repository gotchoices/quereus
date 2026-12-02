description: A table kept up to date from a query can now declare a copied column `not null` even when the storage underneath may hold an old row without a value; the table inherits that doubt, so no query answer changes, and a stored row breaking the declaration is kept and found rather than hidden.
prereq: declared-vs-verified-third-nullability-state
architecture: docs/materialized-views.md
difficulty: hard
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`BackingShape.unverifiedNotNull`; `deriveBackingShapeUnguarded` column build; `shapeFacts` / `adoptShapeFacts` (was `adoptShapeSources`); `buildTableDerivation`; `assertDetachKeepsNotNullTrue` + `storedColumnHoldsNull`; `tryRecompileMaterializedViewLive`; `restoreUnaffectedMaterializedViews`; `classifyBackingReshape` NOTEs)
  - packages/quereus/src/runtime/emit/materialized-view.ts (refresh fast path calls `adoptShapeFacts`)
  - packages/quereus/src/runtime/emit/alter-table.ts (`runDropMaintained` runs the detach scan)
  - packages/quereus/src/schema/derivation.ts (`TableDerivation.unverifiedNotNull`)
  - packages/quereus/src/vtab/capabilities.ts (`columnNeverNullOnRead` reads the derivation)
  - packages/quereus/src/vtab/memory/module.ts (`findBestAccessPlan` IS NULL / IS NOT NULL proofs)
  - packages/quereus/src/core/derived-row-validator.ts (NEW image typed with `tableColumnReadType`)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`assertDerivedNotNullHolds`), core/database-materialized-views.ts (`postApplyBackingChanges` calls it under `REPR_STRICT`)
  - packages/quereus/src/vtab/backing-host.ts (contract: no NOT NULL check on the privileged surface)
  - packages/quereus/test/maintained-table-declared-nullability.spec.ts (new)
  - docs/materialized-views.md (§ Declared and verified NOT NULL, new), docs/types-inference.md, docs/mv-backing-host.md, docs/sql-alter.md, docs/module-capabilities.md, docs/schema-undo-plan.md
  - tickets/blocked/invariant-register-outgrows-word-cap.md (held-back MV register entry appended)
----
Second step of "keep declared apart from verified" (requested from Lamina's board; direction decided by Nathan Allan, 2026-12-01). With this change a host can declare `not null` on a maintained table over a module whose every NOT NULL is unverified (`permitsGrandfatheredNotNullViolators`).

## What changed

**Shape check compares declarations.** `deriveBackingShapeUnguarded` builds each backing column with `notNull: declaresNotNull(c.type)` and records `shape.unverifiedNotNull`: the indices where `isUnverifiedNotNull(c.type)`. Every table-vs-shape comparison goes through `backingNotNullMatches` and so now compares declarations, with no further change. The check is still exact in both directions. A materialized view written without a column list now gets a NOT NULL backing column over such a source.

**The derived table inherits the doubt.** `TableDerivation.unverifiedNotNull` is runtime state: never serialized, and set to `undefined` when empty. One helper, `adoptShapeFacts(d, shape)`, sets it together with the source sets. `adoptShapeSources` was renamed to `adoptShapeFacts`, and `buildTableDerivation` spreads the same `shapeFacts(shape)`. It is called at:
- `buildTableDerivation`, which covers create, import, adopt and attach;
- the reshape site in `reshapeBackingInPlace`;
- the refresh fast path;
- `tryRecompileMaterializedViewLive`, before it re-registers;
- `restoreUnaffectedMaterializedViews`, after its source-drift check. This site is not in the ticket's list; the sets already agree there.

`columnNeverNullOnRead` returns false for a listed column. Its `Pick` now includes `derivation`.

**Sites that read a NOT NULL as a fact about stored rows** now go through the read-side answer:
- the memory module's IS NULL and IS NOT NULL proofs;
- the derived-row validator's NEW image, via `tableColumnReadType(mv, i)`.

**Detach.** `runDropMaintained` calls `assertDetachKeepsNotNullTrue` before `detachMaintainedDerivation`, which stays synchronous. For each listed column it runs `select 1 from <t> where <col> is null limit 1`, with the read-side rewrite suppressed, and refuses with the ticket's message (StatusCode.CONSTRAINT) if a row comes back. Two details:
- **Stale table.** Reading a stale table re-plans its body and throws when the body no longer plans, yet detaching a stale table is an existing, tested path (51.7 §9). So for a stale table the scan runs over a catalog copy marked current (`{...mv, derivation: {...derivation, stale: false}}`), restored in `finally`.
- **Schema unwind.** The scan stands down when `db._isSchemaUnwinding()` is set, like the other unwind guards (docs/schema-undo-plan.md updated).

**Strict-lane backstop.** `assertDerivedNotNullHolds` runs first in `postApplyBackingChanges`, under `REPR_STRICT` only. Using `columnNeverNullOnRead`, it asserts that no inserted or updated image holds NULL in a column whose NOT NULL the table verifies, and throws `RepresentationError` (reusing `assertAnnouncedNonNull`).

**NOTEs** are at the `tightenNotNull` push (the validating tighten over an unverified NOT NULL; names backlog `feat-constraint-trust-refresh-declares-unverified-not-null`), at the added-column tighten, and in `tryRecompileMaterializedViewLive` (no plan invalidation if the unverified set changes; names `constraint-trust-not-null-state-per-column`).

## Classification of `.notNull` reads (the ticket asked for this list)

- `core/database-materialized-views*.ts`: no `.notNull` reads at all. The plan builders' NOT NULL questions already use `columnNeverNullOnRead(sourceSchema, …)`, which now sees a maintained source's derivation.
- `core/derived-row-validator.ts`: the NEW image was built from the declaration (`columnSchemaToScalarType`), which is a statement about a stored row, so it changed to `tableColumnReadType`. The OLD image is always NULL, so it stays.
- `materialized-view-helpers.ts`:
  - **Comparisons of declarations** stay: `describeAttachShapeMismatch`, `backingNotNullMatches`, `describeBackingShapeMismatch`, `classifyBackingReshape` (tighten / loosen op choice), and `rawReadingIsTheLiveOne`.
  - **Construction, not a read:** `reshapeOpToChange`'s `{ ...op.col, notNull: false }` adds a column nullable before the reconcile.
  - **The shape build** now uses `declaresNotNull`.

## Validation run

- `corepack yarn lint` (quereus: eslint and test type-check): clean.
- `corepack yarn test` (quereus): 11234 passing, 0 failing.
- `node test-runner.mjs --repr-strict --no-bail`: 11243 passing, **1 failing**: `51.7.1-maintained-table-filter-narrowed-not-null.sqllogic`. This is the new assertion catching a real defect that predates this ticket, reported in `tickets/.pre-existing-error.md`. A materialized view whose body reads a plain view with a `where` ignores that `where` during row-time maintenance. It reproduces with only the memory module and a nullable column (`mvw` over `W … where s.k > 5` keeps rows `W` excludes). The likely site is `buildInverseProjectionPlan`, which reads the filter from `mv.derivation.selectAst.where`, the body's own AST, where an inlined view's filter does not appear. The same read is in `buildDeltaAggregateDescriptor`. Per the ticket, the assertion was not weakened. Note that the stock runner uses `--bail`, so a plain `yarn test:repr-strict` stops at that file.
- Store lane: `QUEREUS_TEST_STORE=true … logic.spec.ts --grep "File: 5[13]"` (all 51.x / 53.x maintained-table and materialized-view files): 18 passing.
- `@quereus/store` package tests: 2026 passing. `@quereus/isolation`: 473 passing. Other workspaces were not run.
- `corepack yarn docs:check`: OK.
- Checked by hand with a throwaway script (no committed test): detaching a **stale** maintained table over `fmem` (source column dropped) succeeds without a violator and refuses with one.

## Tests added (`packages/quereus/test/maintained-table-declared-nullability.spec.ts`, `fmem` = memory + flag)

- *declares not null over the source, and reads it as unverified through a chain*: `table_info` notnull = 1, `select id, v` announces `nullable: true, declaredNotNull: true`, and a second table maintained from the first announces the same.
- *stores a violating row as given and finds it*: after `ingestExternalRowChanges` reports `[2, null]`, `where v is null` returns id 2 and `count(*), count(v)` returns 2, 1. Confirmed to fail with the memory-module proof reverted.
- *refuses a nullable declaration over a body that declares not null*: `/body derives not null but the table declares nullable/`.
- *a materialized view creates its backing column not null and reads it as unverified*.
- *a body filter that proves not null derives a verified column*: `where v is not null and id is not null` gives `nullable: false`.
- *drop maintained refuses while a stored row breaks the declaration*: `/column 'v' .*holds rows with no value/`, and the derivation stays. Confirmed to fail without the detach scan.
- *drop maintained over rows that keep the declaration leaves a verified table*: after detach, the columns announce `nullable: false`.

## Known gaps and judgment calls for the reviewer

- **The repr-strict lane is red** until the view-filter maintenance defect above is fixed (the triage pass picks it up from `.pre-existing-error.md`). That defect is a wrong result in the default lane today. 51.7.1's assertions do not look at `T5` after section 6, so the default lane stays green.
- **The strict assertion covers row-time and flush maintenance only** (`postApplyBackingChanges`). The attach reconcile, refresh and create-fill writes are not checked; the ticket named only the maintenance-write site.
- **The refusal on a stale table can be hard to act on.** "Filter them out in the body" does not apply when the body no longer plans. The way out is then `set maintained as <new body>`, or dropping the table.
- **Rename paths.** `applyMaterializedViewRewrite` → `renameShiftedBackingColumns` does not call `adoptShapeFacts`. A rename cannot change what the body verifies, and that path sets the source sets from its own overrides.
- **Register entry held back.** `docs/invariants.md` has 13 words of room, so the drafted MV entry was appended to `tickets/blocked/invariant-register-outgrows-word-cap.md`, per the precedent. The rule is in `docs/materialized-views.md` § Declared and verified NOT NULL.
- **Cosmetic.** The memory module's empty-plan explanation string still reads "IS NULL on NOT NULL column".

## Release notes (behaviour change for persisted catalogs)

- A store-hosted materialized view over a source on a module declaring `permitsGrandfatheredNotNullViolators` was persisted with nullable backing columns. On reopen the adopt gate (`backingShapeMatches`) no longer matches, and the existing refill path rebuilds it once. Not exercised by a test here.
- A `create table … maintained` table persisted with `null` columns over such a source now fails its shape check on import (`body derives not null but the table declares nullable`). The host changes the declaration to `not null`.
- Over such a source, `create table … maintained` now requires `not null` where the source declares it, and refuses `null`. Over verified sources nothing changes.
- `alter table … drop maintained` can now refuse (see above).
