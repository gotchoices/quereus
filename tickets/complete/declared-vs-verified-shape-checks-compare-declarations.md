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
  - packages/quereus/src/planner/building/foreign-key-builder.ts (parent-side OLD image typed with `tableColumnReadType`; review fix)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`assertDerivedNotNullHolds`), core/database-materialized-views.ts (`postApplyBackingChanges` calls it under `REPR_STRICT`)
  - packages/quereus/src/vtab/backing-host.ts (contract: no NOT NULL check on the privileged surface)
  - packages/quereus/test/maintained-table-declared-nullability.spec.ts (new)
  - docs/materialized-views.md (§ Declared and verified NOT NULL, new), docs/types-inference.md, docs/mv-backing-host.md, docs/sql-alter.md, docs/module-capabilities.md, docs/schema-undo-plan.md
  - tickets/blocked/invariant-register-outgrows-word-cap.md (held-back MV register entry appended)
----
Second step of "keep declared apart from verified" (direction decided by Nathan Allan, 2026-12-01). A maintained table, or a materialized view's backing table, over a source module whose NOT NULLs are declared but not verified (`permitsGrandfatheredNotNullViolators`) now declares `not null` where its body declares it. The table records which of those NOT NULLs its body does not verify, and reads them as nullable, so no query answer changes. A violating row is stored as given, and `drop maintained` refuses while one is stored.

## What landed (`ticket(implement): declared-vs-verified-shape-checks-compare-declarations`)

- **Shape check compares declarations.** `deriveBackingShapeUnguarded` builds backing columns with `notNull: declaresNotNull(type)` and records `BackingShape.unverifiedNotNull` (indices where `isUnverifiedNotNull`). Every table-vs-shape comparison (`backingNotNullMatches`) therefore compares declarations, and it is still exact in both directions.
- **The derivation inherits the doubt.** `TableDerivation.unverifiedNotNull` is runtime-only, never serialized, and `undefined` when empty. It is set with the source sets by `shapeFacts` / `adoptShapeFacts` (renamed from `adoptShapeSources`) at create/import/adopt/attach (`buildTableDerivation`), reshape, the refresh fast path, `tryRecompileMaterializedViewLive` and `restoreUnaffectedMaterializedViews`. `columnNeverNullOnRead` returns false for a listed column.
- **Read-side sites** now use the read answer instead of the declaration: the memory module's IS NULL / IS NOT NULL access-plan proofs, and the derived-row validator's NEW image (`tableColumnReadType`).
- **Detach.** `runDropMaintained` calls `assertDetachKeepsNotNullTrue`, which runs `select 1 … where <col> is null limit 1` per listed column with the read-side rewrite suppressed, and refuses (`StatusCode.CONSTRAINT`) if a row comes back. For a stale table the scan runs over a catalog copy marked current, restored in `finally`. It stands down during a schema unwind.
- **Strict-lane backstop.** Under `REPR_STRICT`, `postApplyBackingChanges` asserts first that no written image holds NULL in a column whose NOT NULL the table verifies (`assertDerivedNotNullHolds`).
- **Backing-host contract** (`vtab/backing-host.ts`): hosts store derived rows as given and must not check NOT NULL on `applyMaintenance` / `replaceContents`.

## Behaviour change for persisted catalogs

- A store-hosted materialized view over a grandfathering source was persisted with nullable backing columns. On reopen the adopt gate no longer matches, and the existing refill path rebuilds it once. No test exercises this.
- A persisted `create table … maintained` declaring `null` over such a source fails its shape check on import (`body derives not null but the table declares nullable`). The host changes the declaration to `not null`.
- `alter table … drop maintained` can now refuse.

## Review findings

Read the implement diff first, then the handoff. Checked: every `.notNull` read in `packages/*/src` (classified as read-side fact vs write-side/declaration comparison), every `columnSchemaToScalarType(col)` call without a nullability override (row images of stored rows), `Schema.addTable`'s behaviour under the stale-swap in the detach scan, the placement of `adoptShapeFacts` in `tryRecompileMaterializedViewLive` (it runs before the body-function drift gate; mutating the derivation on a decline is harmless, since the value is the current truth), the NOTE references (`constraint-trust-not-null-state-per-column` and `feat-constraint-trust-refresh-declares-unverified-not-null` both exist on the board), and the docs the change touches.

**Fixed in this pass (minor):**
- `planner/building/foreign-key-builder.ts` `buildParentSideFKChecks`: the OLD image of a parent row was typed from the declaration (`columnSchemaToScalarType`). OLD is a stored row, so a NOT NULL that is declared but unverified, on a grandfathering module or now on a maintained parent, may hold NULL there. Changed to `tableColumnReadType(tableSchema, i)`, matching what the prior ticket did for UPDATE's OLD image. This was the last row image of a stored row still typed from the declaration (insert/update NEW images are write-side and stay declared).
- `docs/materialized-views.md` § Declared and verified NOT NULL claimed the strict backstop covers "every row image a maintenance write produces". Narrowed it to row-time and flush applies, and noted that the create fill, refresh and attach reconcile are not checked, which is what the code does.
- Memory module empty-plan explanation now reads "IS NULL on never-null column" (no test asserts the string).
- Test added: *drop maintained on a stale table whose body no longer plans still finds the violating row*. The stale catalog swap was the only branch verified only by hand. Without the swap the detach fails with a body-planning error instead of the refusal (confirmed by temporarily removing the branch).
- `tickets/backlog/debt-oversized-source-files.md`: updated `materialized-view-helpers.ts` to 3,483 lines (`wc -l`, 2026-12-01).

**Pre-existing defect surfaced by the implementer:** the repr-strict failure in `51.7.1-maintained-table-filter-narrowed-not-null.sqllogic` (row-time maintenance ignored a plain view's `where`) was fixed by the triage commit `tess: triage pre-existing test failure` before this review. The strict lane is now green.

**Judgment calls reviewed and kept:**
- The stale-swap re-registers the record through `Schema.addTable`. That is a plain map set, which returns the same object when nothing needs correcting, so the later `detachMaintainedDerivation(live)` still holds the registered record. A concurrent reader during the scan would see the table as current. That is acceptable for a DDL statement and not reachable within one connection's serialized execution.
- Rename paths (`renameShiftedBackingColumns`) do not re-adopt `unverifiedNotNull`. A rename cannot change what the body verifies, and the column indices are unchanged.
- The strict assertion covers only maintenance applies. Extending it to fill/refresh writes would need a separate hook in the fill path, and the ticket named only the maintenance-write site. The docs now say so.

**Tripwires:** none new. The implementer's NOTEs (validating tighten over an unverified NOT NULL in `classifyBackingReshape`; no plan invalidation when only the unverified set changes in `tryRecompileMaterializedViewLive`) are correctly conditional and name their backlog/plan tickets.

**Tickets filed:** none. The only class-level finding (row images of stored rows typed from the declaration) is retired by the fix above. No `columnSchemaToScalarType(col)` call that types a stored row remains.

**Tests:** the implementer's seven tests each pin a behaviour named in docs/materialized-views.md § Declared and verified NOT NULL. None restates the implementation or mocks a repo-owned module (the flagged memory subclass is the documented way to get a grandfathering module), so none were cut.

**Validation:**
- `packages/quereus` `corepack yarn lint`: clean.
- `corepack yarn test`: 11235 passing.
- `node test-runner.mjs --repr-strict --no-bail`: 11245 passing, 0 failing.
- Store lane (`QUEREUS_TEST_STORE=true … logic.spec.ts --grep "File: (5[13]|.*(foreign|fk))"`): 35 passing.
- `corepack yarn docs:check`: OK.
- Other workspaces were not re-run; nothing outside `packages/quereus` changed in this pass.
