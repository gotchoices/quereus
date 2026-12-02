description: When a statement writes rows while foreign-key checking is switched off, the engine now records that the affected foreign keys may no longer hold, before the first row is written, so queries stop silently leaving out rows that have no parent. Needs a review pass.
prereq: constraint-trust-check-and-foreign-key-readers
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/planner/building/breakable-foreign-keys.ts (new: `breakableForeignKeys`, `ForeignKeyWrite`)
  - packages/quereus/src/planner/nodes/dml-executor-node.ts (`foreignKeysCheckedAtBuild`, `breakableForeignKeys`; constructor params now all explicit)
  - packages/quereus/src/planner/building/insert.ts (`insertBreakableForeignKeys`; one read of the option shared with `buildUpsertUpdateValidation`), update.ts, delete.ts
  - packages/quereus/src/runtime/emit/dml-executor.ts (`markForeignKeysWrittenUnchecked`; called once per execution in `runWithStatementSavepoints`)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`parentSideForeignKeysEnforced`, the runtime backstop), packages/quereus/src/runtime/fk-statement-batch.ts (both flushes)
  - packages/quereus/src/schema/manager.ts (`_markForeignKeysUnverified(refs, include?)`), schema/constraint-verification.ts (`foreignKeyMarkPending` identity fast path), schema/table.ts (`foreignKeyReferencesAnyColumn`, now also used by `markForeignKeysReferencingColumn` in runtime/emit/alter-table.ts)
  - packages/quereus/test/logic/41.20-fk-written-unchecked-is-unverified.sqllogic (new), packages/quereus/test/optimizer/fk-trust-gated-by-capability.spec.ts
  - packages/quereus/src/core/database.ts (option description), packages/quereus-bundle/src/import-verify.ts (comment)
  - docs/module-capabilities.md, docs/bundle.md, docs/sql-constraints.md, docs/usage.md, docs/runtime-dml.md, docs/determinism.md
----
Second step of `constraint-trust-check-and-foreign-key-state`. Retires the backlog bug `bug-optimizer-trusts-foreign-keys-written-with-enforcement-off` (its reproduction is the new sqllogic's first case).

## What was built

**Plan-level facts.** Each DML builder reads `foreign_keys` once into a local that every gate it has uses (INSERT passes it into `buildUpsertUpdateValidation`), and puts two facts on the `DmlExecutorNode`, carried through `withChildren`:

- `foreignKeysCheckedAtBuild` — the value read.
- `breakableForeignKeys` — `{ childTable, fk }` pairs from `breakableForeignKeys(schemaManager, table, write)`, computed whatever the option says:
  - own keys: INSERT all; UPDATE those over an assigned column (the same `assignedColumnIndices` set the child-side check uses).
  - inbound keys (`getReferencingForeignKeys`): DELETE all; INSERT all when it can displace a row (statement `or replace`, or with no OR clause a declared REPLACE via `tableDeclaresReplaceConflict`, or a `do update` arm), else none; UPDATE all when the table declares REPLACE (an eviction deletes another row — an addition to the ticket's rule, which named REPLACE for INSERT only), else those whose parent columns it assigns (`foreignKeyReferencesAnyColumn`).
  - INSERT with `skipRowChecks` (ALTER PRIMARY KEY row copy): empty.
  - Shared frozen empty list when the table has no keys either way.

**Execution.** `runWithStatementSavepoints` clears a per-execution flag at the first pulled row and calls `markForeignKeysWrittenUnchecked`, which marks the list unless the option was on at build **and** is on now. This is before that row's `processRow`, so before any `vtab.update`, row-time maintenance or FK action. Zero-row executions mark nothing. Accepted-tradeoff `NOTE:` there for the over-mark when a plan built with the option on runs with it off (its baked child checks did run).

**Runtime backstop.** `parentSideForeignKeysEnforced(db, parent, op, 'restrict' | 'actions')` replaces the bare option check in `executeForeignKeyActions`, `assertTransitiveRestrictsForParentMutation`, `assertNoRestrictedChildrenForParentMutation`, `flushParentRestrictBatch` and `flushFkActionBatch`. When the option is off it marks the inbound keys of that action kind (module-level predicates, so no closure per call) and returns false. Carries the ticket's `NOTE:` (marks after the write for a mid-execution toggle). Not added at `getBatchableFkActions` / `getBatchableRestrictFks`: they return "not batchable" when off, which routes to the per-row sites, which mark. Not added at the two lens sites (comment says why, see below).

**Supporting changes.** `foreignKeyMarkPending` answers directly when handed the live object (what the reverse index returns, which is rebuilt on every `table_modified`), so the per-row backstop does not build the body matcher's closures. `_markForeignKeysUnverified` takes an optional `include` filter. `DmlExecutorNode`'s positional optional params became explicit `T | undefined` so the two new required params can follow; all three builders already passed every argument.

## Confirmed by reading (asked for by the ticket)

- **No optimizer reader trusts a logical (lens) FK.** Logical tables are registered as views (`lens-compiler.ts` `addView`); every `TableReferenceNode` comes from `findTable` over registered tables; so `lookupCoveringFK` / `seedTableForeignKeyInds` only ever see basis schemas. The lens gates in `view-mutation-builder.ts` contribute nothing; lens-routed basis writes go through the ordinary builders and mark their basis keys.
- **No stale maintenance handle.** At the mark the execution's `backingConnCache`, deferred-rebuild set and residual batch are empty; `maintainRowTime` and `_hasRowTimeCoveringStructures` look plans up per row; the maintained-table recompile runs synchronously inside the `table_modified` listener. The DELETE/UPDATE `fkBatches` were captured before the mark and hold child records that differ only in `unverified` (used for names and columns only).
- **Store.** The store's `table_modified` arm refreshes the connected table's cached record and compare-writes the catalog (DDL text unchanged). `--store` runs of 41.20 and the main FK sqllogic files pass.
- **Re-execution.** The first execution's mark drops the statement's own plan; the next execution re-plans, and the plan's key objects are then the live ones, so `foreignKeyMarkPending` finds them already unverified (no announcement, no thrash).

## Tests

- `test/logic/41.20-fk-written-unchecked-is-unverified.sqllogic` (new): (1) the ticket's reproduction — child insert with the option off → `verified` 0, anti-join counts the orphan; the checked insert before it leaves `verified` 1; (2) the parent-side twin — `delete from p2` with the option off; (3) the maintained-table case — `mt3 maintained as select c3.id from c3 join p3 …`, unchecked insert of an orphan into `c3`, `mt3` equals the real join. Each case was confirmed to fail with the execution-level mark disabled (case 3 run in isolation: `mt3` got the orphan row).
- `test/optimizer/fk-trust-gated-by-capability.spec.ts`: the four control cases (inner elimination, semi, anti, plus the header) now assert correct answers on plain memory. The capability cases, IND/lookup unit cases and the multi-hop case put the key back to verified after the orphan insert (`setupParChi(…, 'verified')`, `reverifyForeignKeys`) so they still isolate `permitsOrphanedForeignKeyRows`.
- No test for the runtime backstop: it only matters for a JavaScript toggle between pulls. Checked with a throwaway spec (deleted): `delete from p returning id` over an `on delete cascade` child, option switched off after the first pulled row → the batched cascade flush skipped and marked (`verified` 0, 3 orphans).

**Triage of the listed files that switch the option off:** all pass unchanged; only the capability spec asserted a wrong answer. `test/property.spec.ts`'s 17 sites turn enforcement off to admit dangling rows for view-write round trips; their oracles read base tables, not a fold.

**Validation:** `corepack yarn lint` (packages/quereus) exit 0; `corepack yarn docs:check` OK; `corepack yarn test` (all workspaces) passes, engine 11250 passing / 23 pending; bundle package 14 passing (after `yarn build` in packages/quereus, since it resolves the engine's `dist`).

## Known gaps and judgement calls for the reviewer

- **Over-marking, both directions of a toggle.** Built-off/run-on marks the inbound keys too, though the runtime RESTRICT walk and cascades did run. The ticket's single rule; recorded at the call site.
- **UPDATE with a declared REPLACE marks every inbound key** (see above). Conservative; drop it if the reviewer reads the ticket's rule as exhaustive.
- **Ingestion seam.** `ingestExternalRowChanges` with `applyForeignKeyActions` calls `executeForeignKeyActions`; if the option is off there, the backstop now marks the propagating inbound keys it skips. The blocked ingestion decision is about rows the seam writes unchecked with the option on; this is independent of it, but say so if it should wait.
- **Per-row cost with the option off.** Each per-row parent-side site now does a reverse-index lookup (which builds its key string) and a `getTable` per covered key, instead of returning at once. No list or closure is allocated once the keys are unverified. Not measured.
- **Rollback / persistence.** Not transactional; not persisted (a store database reopened after an unchecked write trusts the key again). Both documented in module-capabilities.md.
- **Bundle import.** Every key of a table the import wrote, and under `onConflict: 'update'` every key referencing one, stays unverified for the session even when verification finds nothing (docs/bundle.md § Verification rewritten). Plain inserts into a parent mark nothing, which is why `import-verify.ts` still strips the child's keys before its orphan scan (comment updated).
- **Filed, pre-existing:** `tickets/backlog/bug-replace-of-referenced-parent-row-skips-restrict.md` — with the option **on**, `insert or replace` over a parent row whose referenced unique column changes runs no RESTRICT check (verified), leaving an orphan under a verified key. Same shape suspected for UPDATE's `replacedRow` arm (static).
- Added a hint to `tickets/implement/constraint-trust-marks-unchecked-maintenance-writes.md` pointing at `parentSideForeignKeysEnforced`.
