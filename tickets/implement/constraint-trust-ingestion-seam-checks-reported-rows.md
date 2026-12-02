description: When a host reports rows it wrote straight into storage (an inbound sync batch, above all), the engine checks those rows against NOT NULL, CHECK and foreign-key rules and records each rule they break as no longer known to hold, so the query optimizer stops relying on it and stops silently leaving such rows out of query results. The rows are still never refused.
prereq: constraint-trust-check-and-foreign-key-readers
architecture: docs/mv-ingestion.md#trust-boundary
difficulty: hard
files:
  - packages/quereus/src/core/database-external-changes.ts (`ingestHoldingMutex` ~:169 — resolve and shape-check every change up front; call the checker after `_createSavepointBroadcast`, before the change loop)
  - packages/quereus/src/core/ingested-row-verification.ts (new — the checker)
  - packages/quereus/src/schema/constraint-builder.ts (`scanChecksOverRows` ~:603 with its `rows` override, `storedRowPredicate` ~:476 — factor a non-throwing "do these rows violate this CHECK" helper that both the ALTER scan and the checker use)
  - packages/quereus/src/planner/analysis/check-extraction.ts (`isRowInvariantCheck` ~:215; `containsNonDeterministicCall` ~:741 shows the subquery/exists walk)
  - packages/quereus/src/core/derived-row-validator.ts (`buildDerivedRowValidator`, `compileDerivedRowCheck`, `validateDerivedRowImage` — the per-row foreign-key compile to share)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`assertNoRestrictedChildrenForParentMutation` ~:452 — the child probe to share; `referencedValuesDiffer` ~:109; `propagatesOnDelete` / `propagatesOnUpdate` ~:60)
  - packages/quereus/src/runtime/fk-column-match.ts (`physicalFkColumnMatches`, `fkMatchWhere`)
  - packages/quereus/src/schema/manager.ts (`setConstraintVerification` ~:1063, `_markConstraintsUnverified` ~:1083, `_markForeignKeysUnverified` ~:1100, `getReferencingForeignKeys`)
  - packages/quereus/src/schema/table.ts (`resolveReferencedColumnsForEnforcement` ~:1399)
  - packages/quereus/test/external-row-change-ingestion.spec.ts (783 lines; its `directWrite` helper ~:47 — put the new cases in a new spec file)
  - docs/mv-ingestion.md (§ Trust boundary already states the rule), docs/invariants.md (MV-021), docs/module-capabilities.md (§ Constraint verification state, "What unchecked statements mark")
----
Decided by Nathan Allan, 2026-12-02: option A. The seam checks each reported row against those rules after the batch is written, and marks broken rules unverified; it never refuses. (No note.)

The specification already says this: docs/mv-ingestion.md § Trust boundary ("It records what the rows break") and invariant MV-021 were edited in the plan stage. This ticket builds it. Snapshot bootstrap, which skips the seam, is the follow-on ticket `constraint-trust-snapshot-bootstrap-checks-loaded-rows`.

## Background

The engine records, per NOT NULL column, CHECK and foreign key, whether the rows stored now are known to satisfy it (docs/module-capabilities.md § Constraint verification state). The optimizer only draws conclusions from constraints known to hold. Ordinary statements and maintenance writes already mark what they skip. Rows reported through `Database.ingestExternalRowChanges` / `ingestExternalRowWrite` are the remaining gap: a sync merge can store a NULL in a NOT NULL column, a row that breaks a multi-column CHECK, or an orphan child, and the constraint stays verified.

Reproduction, measured on v5.8.0 (with `v` declared NOT NULL — the original measurement's write-up left that out): `create table src (id integer primary key, v text not null)`, `create table mt (id integer primary key, v text not null) maintained as select id, v from src`, a row `(1, 'a')` inserted normally, then `(2, null)` written straight to storage and reported through `ingestExternalRowChanges`. Afterwards `select id from mt where v is null` returns no row although `select count(*), count(v) from mt` returns `2, 1`. After this ticket it returns `2`, and so does the same query over `src`.

## Design

### Where it runs

In `ingestHoldingMutex`:

1. Before `_ensureTransaction`, resolve and shape-check **every** change (today this happens per change inside the loop). This also makes "an unknown table errors with `NOTFOUND` before any effect" literally true.
2. After `_createSavepointBroadcast` and before the change loop, call the checker once over the whole batch. Every row of the batch is already in storage (the sync adapter writes all tables' rows inside the `write` callback; `ingestExternalRowChanges` callers wrote before calling), so a parent reported later in the batch is visible. Marking before the loop means `table_modified` re-plans a maintained table that relied on a constraint before maintenance carries the rows into it.

The check is not a facet: it runs regardless of `captureChanges`, `maintainMaterializedViews`, `applyForeignKeyActions` and `assertionFailureMode`, and regardless of `pragma foreign_keys` (it detects, it does not enforce).

### The checker (`core/ingested-row-verification.ts`)

Group the batch by table (skip a table that is itself maintained: reporting one is out of contract, and its state is derived). Per table, gather:

- **images**: the `newRow` of every insert and update, as a `RestorableRows` (`vtab/rollback-states.ts`: a thunk returning an `Iterable` or `AsyncIterable` of rows). Take this shape so the bootstrap ticket can feed a whole-table stream through the same code.
- **updates**: `(oldRow, newRow)` pairs, for the child-side "did the key change" skip.
- **parent changes**: every delete's `oldRow` and every update's `(oldRow, newRow)`.

Then, per table, in this order, reading the **live** record each time (an earlier mark swaps it). Skip every constraint that is already unverified on the live record; that is what keeps the steady-state cost of an active replica low.

1. **NOT NULL.** For each declared `notNull` column, any image holding NULL there breaks it. Collect, then one `schemaManager.setConstraintVerification(schema, table, { notNull: { col: false, … } })` per table.
2. **CHECK.** Only CHECKs where `isRowInvariantCheck` holds and the expression contains no subquery or `exists` (factor a `containsSubquery` from the walk in `containsNonDeterministicCall` if nothing like it exists). For each, run the ALTER scan's SQL over the images via the `rows` override of `scanChecksOverRows`. The images are then read as a `TableLiteralNode` (`planner/building/table.ts` `scanSuppliedRows`), which lifts no fact from the table's declared CHECKs, so the scan is not folded away by the CHECK it is testing. `storedRowPredicate` screens `old.` conjuncts and the context-variable rules apply exactly as in the ALTER scan. Refactor so the scan reports "violated" instead of throwing (exceptions are not control flow here): e.g. `rowsViolateCheck(db, table, check, rows): Promise<boolean>`, which `scanChecksOverRows` then uses and throws on. Collect, then one `_markConstraintsUnverified(schema, table, { checks })`.
   This must run **after** step 1 has marked the table: the literal's column types come from `relationTypeFromTableSchema`, which types a still-verified NOT NULL column as never-null, and a CHECK such as `check (v is not null or …)` would otherwise be folded true over an image holding NULL.
3. **Own foreign keys (child side).** For each foreign key, evaluate each image whose key columns are all non-NULL (MATCH SIMPLE); for an update, only when some child key value differs (binary) from the old image. The first image with no parent breaks the key; stop evaluating that key. Compile the existence test through the same builder DML uses, `buildChildSideFKChecks`, as `derived-row-validator.ts` does. Factor its compile (`compileDerivedRowCheck`) into a raw evaluator that returns the value, plus the throwing wrapper the derived validator keeps. Type the NEW attributes **nullable** (`columnSchemaToScalarType(col, { nullable: true })`, not `tableColumnReadType`), since these rows were never checked. Evaluate inline, never through the deferred-constraint queue. Compile once per table per batch. Mark with `_markForeignKeysUnverified([{ childTable, fk }])`.
   Do not use the orphan scan (`foreignKeyOrphanScan`) with the child overridden by the images. For a self-referencing key the override would replace the parent read too, so a parent that sits only in storage would not be seen.
4. **Foreign keys into this table (parent side).** For each `{ childTable, fk }` from `getReferencingForeignKeys(table)` (checking the child's live `fk.unverified`), skip the key when the `applyForeignKeyActions` facet is on, `foreign_keys` is on, and the key's action for this operation propagates (`propagatesOnDelete` / `propagatesOnUpdate`): the cascade repairs the child. Otherwise, for each delete, and each update where `referencedValuesDiffer`, whose old referenced values are all non-NULL: probe for a child row still holding the old values. Factor that probe (`physicalFkColumnMatches` + `fkMatchWhere` + `db._internalStatementCache.probe`) out of `assertNoRestrictedChildrenForParentMutation`, so the RESTRICT check and this checker share one copy. A hit breaks the key.
   Do not write this as an anti-join against the parent. The child declares the key verified, so `ruleAntiJoinFkEmpty` would fold it to empty.

If judging a constraint throws (a CHECK expression raising an error on some image, say), log it and mark that constraint unverified: the rows are not known to satisfy it. Never fail the batch for it.

### Docs

- docs/invariants.md MV-021: add a `code:` pointer to the checker (keep the single `guard:`). The register is 21 words from its 12,000-word cap (`yarn docs:check` prints the margin). Keep the pointer to one line and the body word-neutral. `tickets/blocked/invariant-register-outgrows-word-cap.md` owns the cap itself.
- docs/module-capabilities.md § Constraint verification state: the "What unchecked statements mark" paragraph already points at the trust boundary. Adjust if what you build differs in any detail.
- docs/mv-ingestion.md § Trust boundary: already describes this design. Correct it wherever the built behaviour differs.

## Edge cases & interactions

- **Partial row now, rest later.** A NULL from an early-arriving column change marks NOT NULL unverified for good, until re-verification exists (`constraint-trust-how-a-constraint-is-verified-again`). This was accepted in the decision. Verified by inspection.
- **Same row twice in one batch.** Every image is judged, including intermediate ones, so a transient NULL marks. This errs toward marking (the sync adapter collapses same-row changes to one op anyway). Verified by inspection.
- **Parent later in the batch than its child.** The parent is already in storage when the checker runs, so the key stays verified. Test (case 3).
- **Delete plus re-insert of the same parent key in one batch.** The parent-side probe finds the child and marks, although a parent holds the key again. This errs toward marking, and it is rare (the sync adapter collapses it to an update, whose key does not change). Verified by inspection. Leave a `NOTE:` at the probe.
- **FK-actions facet on, CASCADE / SET NULL / SET DEFAULT.** Skipped, because the cascade (a DML statement, which follows the statement rules) repairs or rejects the child. RESTRICT is suppressed on this path, so RESTRICT keys are always probed. With `foreign_keys` off the cascades do not run, so every key is probed. Test (case 4, cascade arm).
- **`pragma foreign_keys = off`.** The check still runs. The existing maintenance gate (`parentSideForeignKeysEnforced(…, 'all', …)`) may also mark keys during the loop, and the two marks are harmless together. Verified by inspection.
- **NOT NULL before CHECK.** Step order as above. Verified by inspection, plus a comment at the call.
- **Self-referencing foreign key.** The compiled child-side check reads the parent from storage, never from the images. Verified by inspection.
- **Collation and type pairing on foreign-key columns.** Both directions reuse the builders the enforcement paths use (`buildChildSideFKChecks`; `fkColumnMatch`'s collation and cast handling), so there is no new comparison logic. Verified by inspection.
- **CHECK with a subquery, partial-mask CHECK (`on insert` / `on update`), or deferrable CHECK.** Not checked: the optimizer lifts nothing from them, and stored rows owe a partial-mask CHECK nothing. Stated in the trust-boundary doc. Verified by inspection.
- **CHECK reading a mutation-context variable.** Handled the way the ALTER scan handles it (`scanContextVariables`), by construction of the shared scan. Verified by inspection.
- **Maintained table reported directly.** Skipped (out of contract). Verified by inspection.
- **Explicit caller transaction.** The checker reads the caller's pending state, like the rest of the seam. Marks are not transactional, so a caller rollback leaves them in place (documented as for statements). Verified by inspection.
- **`ingestExternalRowChanges` (write made before the call).** A statement can run between the caller's write and the seam with a plan that trusts the constraint. This is the existing documented window (module-capabilities.md guarantee 3), and `ingestExternalRowWrite` closes it. The sync adapter uses the latter. No change.
- **Lock-free committed reads (`readConcurrency: 'committed'`).** These can see committed-KV rows the sync adapter wrote before the mark lands. This is the documented known limit 4 (`debt-concurrent-reads-schema-gate`). No change.
- **Mid-batch failure after marking.** The batch unwinds its derived effects but the marks stay. That is consistent: the storage rows also stay. Verified by inspection.
- **Cost.** On a replica whose constraints still hold: one pass over the images for NOT NULL, one prepared scan per CHECK per table per batch, one compiled evaluation per foreign key per changed image, and one child probe per inbound key per parent delete or key change. Once a constraint is unverified it costs nothing. Not measured. Leave a `NOTE:` tripwire at the checker's entry: if large sync batches show this in profiles, deduplicate key tuples per batch and cache the compiled checks by table record.

## Tests

Put these in a new spec, e.g. `packages/quereus/test/ingestion-constraint-verification.spec.ts`. Reuse the `directWrite` pattern from `external-row-change-ingestion.spec.ts` (copy it, or move it to `test/helpers/` if you prefer). Observe through `table_info(…).notnull_verified`, `check_constraint_info(…).verified`, `foreign_key_info(…).verified`, plus one query result. Four cases, each one behaviour:

1. **The reproduction above.** After the seam reports `(2, null)`: `select id from src where v is null` and the same over `mt` both return `2`, and `notnull_verified` for `src.v` is `0`.
2. **CHECK precision (why option A over B).** `t (id integer primary key, a integer, b integer, check (a < b))`. Reporting `(1, 5, 1)` gives `verified = 0`. On a second table, reporting a clean row leaves `verified = 1`.
3. **Child foreign key.** One batch reports a child before its parent, and the key stays `verified = 1`. A batch reporting a child whose parent does not exist gives `verified = 0`.
4. **Parent foreign key.** With the facet off, reporting the delete of a parent that a child still references gives `verified = 0`. With the facet on and `on delete cascade`, the same delete leaves `verified = 1` (the cascade removed the child).

Run `corepack yarn workspace @quereus/quereus lint`, `… test`, and `corepack yarn docs:check`. Run `corepack yarn workspace @quereus/sync test` too, since the sync adapter drives this seam on every incremental batch.

## TODO

- Resolve and shape-check all changes before `_ensureTransaction` in `ingestHoldingMutex`.
- Factor the non-throwing CHECK-violation helper out of `scanChecksOverRows`.
- Factor the raw foreign-key evaluator out of `derived-row-validator.ts` (nullable NEW typing as an option).
- Factor the child-existence probe out of `assertNoRestrictedChildrenForParentMutation`.
- Write `core/ingested-row-verification.ts` (steps 1–4, error-marks-and-logs, `NOTE:` tripwires) and call it before the change loop.
- Add the four test cases.
- Update MV-021's `code:` pointer, and reconcile mv-ingestion.md / module-capabilities.md with what was built.
