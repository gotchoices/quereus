description: A storage module can now say, column by column and for as long as it holds, that the rows it stores may break a column's NOT NULL, and change that as rows come and go; queries stop relying on that column the moment the call returns, and tables kept up to date from it follow. Review the change before it is archived.
prereq: declared-vs-verified-shape-checks-compare-declarations
architecture: docs/module-capabilities.md
difficulty: hard
files:
  - packages/quereus/src/schema/column.ts (`ColumnSchema.notNullUnverified`)
  - packages/quereus/src/vtab/capabilities.ts (`columnNeverNullOnRead` reads it; jsdoc of `delegatesNotNullBackfill` / `permitsGrandfatheredNotNullViolators`)
  - packages/quereus/src/schema/constraint-verification.ts (NEW — `ConstraintVerificationChange`, `columnsAfterVerificationChange`)
  - packages/quereus/src/schema/manager.ts (`setConstraintVerification`; `commitTagUpdate` renamed `commitCatalogOnlyTableSwap` and now returns the registered record)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`tryRecompileMaterializedViewLive` tail; new `reregisterMaintainedRecord`, `announceVerificationChange`; `sameNameSet` generalized to `sameMembers`)
  - packages/quereus/src/core/database-materialized-views.ts (listener comment only), packages/quereus/src/core/database.ts (`ingestExternalRowWrite` jsdoc)
  - packages/quereus/src/schema/lens-prover.ts (`NOTE:` in `classifyNotNullConstraint`)
  - packages/quereus/src/index.ts (exports `ConstraintVerificationChange`)
  - packages/quereus/test/constraint-verification.spec.ts (NEW), packages/quereus/test/plan/schema-event-name-casing.spec.ts (comment rename only)
  - docs/module-capabilities.md (§ Constraint verification state, new; two inventory rows), docs/module-authoring-schema-changes.md (§ Verification state in the returned schema, new), docs/schema.md (ColumnSchema, Table Lookup row, Event Types row), docs/mv-schema-change.md (§ A source's verification change, new)
  - tickets/blocked/invariant-register-outgrows-word-cap.md (held-back invariant draft appended)
----
Third step of "keep declared apart from verified" (direction decided by Nathan Allan, 2026-12-01). Before this, the only way to say "declared NOT NULL but stored rows may not satisfy it" was the module-wide flag `permitsGrandfatheredNotNullViolators`, for every column of every table, for good. Now each column carries it on the registered table, and a module reports and changes it. The flag still works unchanged and is OR-ed with the per-column state; it is retired by `constraint-trust-retire-module-wide-flags`. CHECK and foreign keys follow in `constraint-trust-check-and-foreign-key-state`.

## What landed

- **The state.** `ColumnSchema.notNullUnverified?: boolean`. Absent means verified. `columnNeverNullOnRead` returns false when it is set, so the column reads as "declared, unverified" (nullable, `declaredNotNull: true`) and every read-side conclusion (key promotion, `IS NULL` folding, FK child nullability, …) drops for that column only. Nothing that reads the declaration changed: `notNull`, write enforcement, generated DDL, `tableSchemaToCatalog` (explicit field picks; the field is not added), the schema hash (hashes DDL ASTs), catalog rendering.
- **Reporting.** A module sets the field on the `TableSchema` it returns from `create` / `alterTable`; the engine registers those as returned. No engine code was needed for this beyond the read.
- **Changing.** `SchemaManager.setConstraintVerification(schemaName, tableName, { notNull: { col: boolean } })`. Unknown table → `NOTFOUND`; unknown or not-NOT-NULL column → `MISUSE`; no difference → returns the registered table and announces nothing. Otherwise registers `{ ...table, columns }` (only changed columns are new objects; a verified column carries no field) and announces `table_modified` with distinct old/new records through the tag-edit swap tail, now named `commitCatalogOnlyTableSwap`. Synchronous; no lock, no module call, no query, no `db.onSchemaChange` event.
- **Derived tables follow.** In `tryRecompileMaterializedViewLive`, after every gate passes: if the re-derived `shape.unverifiedNotNull` differs from the recorded set, the set is adopted, the maintained table's record is swapped for `{ ...backing }` (derivation shared), maintenance is re-registered against the new record, and a genuine `table_modified` is announced for the maintained table (after registration succeeds). Statements reading it re-plan; a table maintained from it recompiles in turn. This replaces the prereq's `NOTE:` that said this invalidation was missing. A view whose key was proved from a now-unverified `NOT NULL UNIQUE` goes stale through the existing superkey gate; nothing new was needed there.
- **Docs.** `module-capabilities.md` § Constraint verification state is the rule's home (the four guarantees verbatim from the plan, reporting, changing, derived tables, not persisted, native-module limit, older row sets). The invariant register has 13 words of room and the split in `tickets/blocked/invariant-register-outgrows-word-cap.md` has not landed, so the drafted SCH entry ("Losing verification drops every plan that relied on it") is appended to that ticket's held-back list.

## Audits done (by reading, as the plan asked)

- **Engine sites that rebuild a column object.** All keep the field: `rekeySchemaPrimaryKey` (`schema/table.ts`) spreads; the rename rewriters (`rewriteTableForTableRename` / `rewriteTableForColumnRename` in `runtime/emit/alter-table.ts`) mutate column ASTs in place and spread the table; the engine-only RENAME COLUMN path (`runRenameColumn`, no `alterTable`) spreads; `cloneTableRewritableAsts` (`schema/catalog-persistability.ts`) spreads. `columnDefToSchema` builds columns from DDL only (create, import, ADD COLUMN, the memory module's own copies), and the MV backing shape builds fresh columns (its doubt rides `TableDerivation.unverifiedNotNull`). Module-routed ALTER results replace columns with the module's own copies: that is the documented native-module limit.
- **`assertCatalogMatchesModule`** compares column count, names, generated-ness and the primary key only (`describeRowLayoutDifference`), not NOT NULL or this field. The tests scan after changing state.
- **Store listener.** `persistTableCatalogEntryIfChanged` writes only when generated DDL differs, so a state change writes nothing; the store's listener also caches the new record as its working copy (`store-module-schema-sync.ts`).
- **Sync.** Peers receive DDL text and rows only; this call emits no DDL event.
- **Other `table_modified` listeners.** Watchers invalidate their plans for the table; cardinality feedback drops its entry for the table (same churn a tag edit causes); assertion evaluator bumps its generation; check-extraction and assertion-hoist caches are keyed by the record object.
- **Mid-iteration statement keeps its plan** (guarantee 3): not tested, per the plan.

## Tests added (`packages/quereus/test/constraint-verification.spec.ts`)

- *makes only the named column read as unverified* — per-column, not per-table: `a` unverified, `b` (NOT NULL UNIQUE) still verified.
- *re-plans a statement prepared before the change* — the same `Statement` object announces verified → unverified → verified. This is the guard named in the drafted invariant.
- *announces nothing for a no-op, and refuses a column not declared NOT NULL* — one `table_modified` for two identical calls; `MISUSE` on a nullable column.
- *a maintained table and a materialized view over it follow the source* — statements prepared over `mt` and over `mv` (an MV over `mt`) before the change re-plan to unverified and back, and neither derivation goes stale. Mutation-checked: with the `announceVerificationChange` call removed this test fails and the rest pass.
- *a materialized view keyed on the column goes stale, still answers, and refresh revives it* — key proved from `b not null unique`.
- *registers the state a module returns from alterTable* — a memory subclass with `delegatesNotNullBackfill` (no grandfather flag) adds `w text not null` over two rows without filling it and returns `w` unverified: `count(*) where w is null` is 2, `w` announces unverified, `id` stays verified.

A scratch check (not kept) confirmed that calling `setConstraintVerification` inside `ingestExternalRowWrite`'s callback, with a maintained table over the source, completes and re-plans a prepared statement (the MV recompile it triggers only plans, it takes no execution lock).

## Validation

- `packages/quereus` `corepack yarn lint`: clean (eslint + test-file tsc).
- `packages/quereus` `corepack yarn test`: 11242 passing, 0 failing.
- `node test-runner.mjs --repr-strict --no-bail`: 11252 passing, 0 failing.
- Store lane, ALTER and MV logic files (`QUEREUS_TEST_STORE=true … logic.spec.ts --grep "File: (4[1-3]|5[1-3])"`): 85 passing. The new spec builds memory databases directly, so the store lane cannot run it.
- After `yarn build:engine`: `@quereus/store` 2026 passing, `@quereus/isolation` 473 passing, `@quereus/sync` 879 passing.
- `corepack yarn docs:check`: OK.
- Not run: the root `yarn test` fan-out over the remaining workspaces (vitest UI/plugin packages), and the full `yarn test:store`.

## Known gaps and judgment calls for the reviewer

- **Drift path swaps without a distinct announce.** If the verification set changed AND `registerMaterializedView` then detects body-function drift, the record has been swapped but only the stale path's same-object backing invalidation is announced. Statements re-plan by name either way and the view is stale, so nothing reads the old conclusions; flagging it in case the reviewer prefers announcing before registration.
- **Diamond chains recompile twice.** A maintained table reading both a source and a table maintained from it is recompiled once from the nested announcement and again from the outer source loop (the second finds no change and only re-registers). Idempotent; not optimized.
- **A host state set on a memory/store table is lost at that table's next module-routed ALTER** (the native modules' results drop the field). Documented as the native-module limit, as planned; lifted by `constraint-trust-check-and-foreign-key-state`.
- **Nothing exercises a store-hosted table through `setConstraintVerification`.** The store listener's no-write behaviour was confirmed by reading `persistTableCatalogEntryIfChanged`, not by a test.
- **Size.** `schema/manager.ts` is 3,902 lines and `runtime/emit/materialized-view-helpers.ts` 3,512 (`wc -l`, 2026-12-01). Both are already listed in `tickets/backlog/debt-oversized-source-files.md`; the per-column diff logic went into a new 55-line module rather than into `manager.ts`. The backlog ticket's recorded counts were not updated.
- **Tripwire added:** the `NOTE:` in `classifyNotNullConstraint` (`schema/lens-prover.ts`): a lens deployed before a basis column loses verification keeps its `proved` NOT NULL classification; revisit if a `proved` obligation is ever used to skip a read-side check.
