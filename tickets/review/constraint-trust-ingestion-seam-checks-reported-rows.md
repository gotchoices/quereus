description: When a host reports rows it wrote straight into storage (an inbound sync batch, above all), the engine now checks those rows against NOT NULL, CHECK and foreign-key rules and records each rule they break as no longer known to hold, so the query optimizer stops relying on it and stops leaving such rows out of query results. The rows are still never refused.
prereq: constraint-trust-check-and-foreign-key-readers
architecture: docs/mv-ingestion.md#trust-boundary
files:
  - packages/quereus/src/core/ingested-row-verification.ts (new — the checker: `ingestedRowsByTable`, `markConstraintsBrokenByIngestedRows`)
  - packages/quereus/src/core/row-image-constraints.ts (new — compile/evaluate a constraint over one row image, shared with the derived-row validator)
  - packages/quereus/src/core/database-external-changes.ts (`resolveChanges` up front; checker call after `_createSavepointBroadcast`, before the change loop)
  - packages/quereus/src/core/derived-row-validator.ts (now built on row-image-constraints.ts; behaviour unchanged)
  - packages/quereus/src/schema/constraint-builder.ts (`rowsViolateCheck` factored out of `scanChecksOverRows`; `storedRowPredicate` gains `skipContextReads`)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`childStillReferencesOldKey` factored out of the RESTRICT check; `foreignKeyActionPropagates`)
  - packages/quereus/src/planner/analysis/check-extraction.ts (`containsSubquery`; `containsContextVariableRef` exported)
  - packages/quereus/test/ingestion-constraint-verification.spec.ts (new)
  - packages/quereus/test/util/direct-write.ts (new — `directWrite`, moved out of two specs)
  - docs/mv-ingestion.md (§ Trust boundary), docs/invariants.md (MV-021 `code:` line)
----
Decided by Nathan Allan, 2026-12-02: option A. The seam checks each reported row against those rules after the batch is written and marks broken rules unverified; it never refuses. (No note.)

## What was built

`Database.ingestExternalRowChanges` / `ingestExternalRowWrite` now:

1. Resolve and shape-check **every** change before `_ensureTransaction` (`resolveChanges`), so an unknown table (`NOTFOUND`) or malformed change (`MISUSE`) fails before any effect.
2. After `_createSavepointBroadcast`, before the change loop, call `markConstraintsBrokenByIngestedRows(db, ingestedRowsByTable(resolved), applyForeignKeyActions && foreign_keys)`. It runs whatever the facets say and whatever `pragma foreign_keys` says.

The checker groups the batch by table (skipping maintained tables) into `IngestedTableRows { table, images?: RestorableRows, priorImages: Map<newRow, oldRow>, parentChanges }`, then per table, re-reading the live record at each step and skipping anything already unverified:

- **NOT NULL** — any image holding NULL in a declared NOT NULL column → one `setConstraintVerification` call.
- **CHECK** — row invariants (`isRowInvariantCheck`) with no scalar subquery / EXISTS (`containsSubquery`, the same screen the optimizer's lift uses). Each is judged by `rowsViolateCheck` over the images (the ALTER scan's SQL with the `rows` override; a scan of supplied rows lifts no fact, so it cannot fold away the CHECK it tests). Runs after NOT NULL so the scan types a just-marked column nullable.
- **Own foreign keys** — per key, images whose key columns are all non-NULL and (for an update) whose key changed binary from the old image are evaluated through `buildChildSideFKChecks` (compiled once per key per table per batch, NEW typed nullable, evaluated inline). First orphan marks.
- **Inbound foreign keys** — per `{child, fk}` from `getReferencingForeignKeys`, each delete / re-key is probed with `childStillReferencesOldKey` (the probe the RESTRICT check now also uses). Skipped for a key whose action propagates when the FK-actions facet is on with `foreign_keys` on.

A constraint that throws while being judged is logged (`quereus:core:ingested-row-verification:warn`) and marked.

## Deviations from the implement ticket (reviewer: check these)

- **Parent-side update short-circuit uses the FK's key equality, not binary.** The ticket said `referencedValuesDiffer` (binary). I reused the RESTRICT check's `anyReferencedColumnChanged`, since the probe was factored out of that check whole. Under a NOCASE key a case-only re-key (`'alice'` → `'ALICE'`) leaves every child matched, and the binary test would have probed and found the child, marking a key that still holds. The child-side "did the key change" skip is binary, as specified. That skip only decides whether to evaluate, so it cannot cause a false mark.
- **CHECK conjuncts reading a mutation-context variable are dropped from the judged predicate** (`storedRowPredicate(…, skipContextReads = true)`, using the lift's own `containsContextVariableRef`). The ticket expected the shared ALTER scan to handle context variables as-is. I tested that: with `check (a > 0 and who > 0) with context (who integer)`, the scan rejects the read of the NOT NULL variable, so the first batch marked the CHECK even for a clean row. Now a clean row stays `verified = 1` and `a = -1` gives `verified = 0`, and the row is visible to `where a <= 0`. I checked this with a throwaway spec that is not kept, so no test pins it.
- **Shared compile lives in a new module** (`core/row-image-constraints.ts`), not exported from `derived-row-validator.ts`. The derived validator is rebuilt on it, with the same NEW typing (`tableColumnReadType`) and the same throw wrapper.
- **`directWrite` moved to `test/util/direct-write.ts`.** `external-row-change-ingestion.spec.ts` and `mv-converge-all.spec.ts` now import it.

## Tests added (`test/ingestion-constraint-verification.spec.ts`)

Each one fails with the checker call disabled. I confirmed this by temporarily short-circuiting `markConstraintsBrokenByIngestedRows`: 4 of 4 failed.

1. **NOT NULL reproduction**: `(2, null)` reported into `src` (NOT NULL `v`) with a maintained `mt`. Afterwards `notnull_verified = 0`, and `where v is null` returns `2` from both `src` and `mt`.
2. **CHECK precision**: `check (a < b)`. `(1,5,1)` on one table gives `verified = 0`, and the row is visible to `where a >= b`. A clean row on a second table leaves `verified = 1`.
3. **Child FK**: a batch that reports the child before its parent leaves `verified = 1`. A batch reporting an orphan gives `verified = 0`.
4. **Parent FK**: with the facet off, a reported parent delete gives `verified = 0`. With the facet on and `on delete cascade`, the same delete leaves `verified = 1` and the child is gone. This arm covers the facet skip: without the skip, the probe (which runs before the cascade) would mark.

## Validation run

- `corepack yarn workspace @quereus/quereus lint`: clean.
- `corepack yarn workspace @quereus/quereus test`: 11262 passing, 23 pending.
- `corepack yarn workspace @quereus/quereus build`, then `corepack yarn workspace @quereus/sync test`: 879 passing.
- `corepack yarn docs:check`: OK. invariants.md is now 16 words under its cap (was 21); `tickets/blocked/invariant-register-outgrows-word-cap.md` owns that.
- Not run: `yarn test:store`. The new spec drives the memory module only, through `directWrite`.

## Known gaps / for the reviewer

- **Cost is unmeasured.** There is a `NOTE:` tripwire on `markConstraintsBrokenByIngestedRows`. On a replica whose constraints still hold, every batch compiles each FK check afresh (build + optimize + emit per key per table) and prepares one scan per CHECK. Sync batches are frequent, so this is the likeliest thing to show up in profiles.
- **`table_modified` fires mid-batch** when a mark lands, before maintenance runs (that is intended, so maintained tables re-plan). Sync and engine suites pass with it, but no test watches a store-backed table's own copy refreshing mid-batch.
- **Same row twice in one batch.** Every image is judged, including intermediate ones, so a transient NULL marks. This errs toward marking, and was accepted in the plan. Verified by inspection only.
- **Delete then re-insert of the same parent key in one batch** marks. A `NOTE:` sits in `parentChangesOrphanChildren`. Verified by inspection only.
- **A parent table whose PK is binary but whose FK compares NOCASE**, holding both `'alice'` and `'ALICE'`: deleting one still probes and finds a child the other parent satisfies, so the key is marked. This errs toward marking. Not noted in code.
- **For the follow-on `constraint-trust-snapshot-bootstrap-checks-loaded-rows`.** A whole-table pass fits `IngestedTableRows` as built: `images` is a re-callable thunk, `priorImages` an empty map, `parentChanges` empty. Its second pass, which checks only certain keys of tables outside the list, has no entry point here yet. It will need to export the own-key step (`markOwnForeignKeysBroken` with a key filter) or something like it.
