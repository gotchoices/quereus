description: When a host reports rows it wrote straight into storage (an inbound sync batch, above all), the engine now checks those rows against NOT NULL, CHECK and foreign-key rules and records each rule they break as no longer known to hold, so the query optimizer stops relying on it and stops leaving such rows out of query results. The rows are still never refused.
prereq: constraint-trust-check-and-foreign-key-readers
architecture: docs/mv-ingestion.md#trust-boundary
files:
  - packages/quereus/src/core/ingested-row-verification.ts (the checker: `ingestedRowsByTable`, `markConstraintsBrokenByIngestedRows`)
  - packages/quereus/src/core/row-image-constraints.ts (compile/evaluate a constraint over one row image, shared with the derived-row validator)
  - packages/quereus/src/core/database-external-changes.ts (`resolveChanges` up front; checker call after `_createSavepointBroadcast`, before the change loop)
  - packages/quereus/src/core/derived-row-validator.ts (rebuilt on row-image-constraints.ts; behaviour unchanged)
  - packages/quereus/src/schema/constraint-builder.ts (`rowsViolateCheck`; `storedRowPredicate` gains `skipContextReads`)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`childStillReferencesOldKey`, `foreignKeyActionPropagates`)
  - packages/quereus/src/planner/analysis/check-extraction.ts (`containsSubquery`; `containsContextVariableRef` exported)
  - packages/quereus/test/ingestion-constraint-verification.spec.ts
  - packages/quereus/test/util/direct-write.ts
  - docs/mv-ingestion.md (§ Trust boundary), docs/invariants.md (MV-021)
----
Decided by Nathan Allan, 2026-12-02: option A. The seam checks each reported row against those rules after the batch is written and marks broken rules unverified; it never refuses. (No note.)

## What was built

`Database.ingestExternalRowChanges` and `ingestExternalRowWrite` resolve and shape-check every change before beginning a transaction, then, inside the batch savepoint and before the change loop, call `markConstraintsBrokenByIngestedRows`. Per reported table (maintained tables skipped), against the live table record and skipping anything already unverified:

- **NOT NULL**: any insert/update image holding NULL in a declared NOT NULL column marks that column.
- **CHECK**: row-invariant CHECKs without a subquery are judged by `rowsViolateCheck` over the images (the ALTER existing-row scan with the images in the table's place). Conjuncts reading a mutation-context variable are left out, as the optimizer's lift leaves them out. Runs after NOT NULL so a just-marked column is typed nullable.
- **Own foreign keys**: images with a full non-NULL key (and, for an update, a key that changed) are probed through the DML child-side existence check, compiled once per key per table per batch, against parents as stored after the whole batch.
- **Inbound foreign keys**: each parent delete or re-key is probed with `childStillReferencesOldKey`, the probe the RESTRICT check also uses. Keys whose action propagates are skipped when the FK-actions facet and `foreign_keys` are both on.

A constraint whose judgement throws is logged and marked. The implement-stage deviations (parent re-key compared under the FK's collation, not binary; context-variable conjuncts dropped; shared compile in its own module; `directWrite` moved to `test/util/`) were reviewed and accepted. They are described in the § Trust boundary text of `docs/mv-ingestion.md`.

## Review findings

Read the diff of `ticket(implement): constraint-trust-ingestion-seam-checks-reported-rows` before the handoff, then every touched file and the docs that describe the seam (`docs/mv-ingestion.md`, `docs/module-capabilities.md` § Constraint verification state, `docs/invariants.md` MV-021, `docs/sql-constraints.md` FK sections).

**Correctness. Checked by reading and by a throwaway spec (deleted).** These cases all behaved as the docs say:
- A CHECK with a context-variable conjunct: a clean row stays verified and a broken row marks.
- A self-referencing FK whose child row is reported before its parent in one batch: stays verified.
- A case-only parent re-key under a NOCASE key: stays verified.
- `check (v is not null or a > 0)` over a row that is NULL in NOT NULL `v`: marks both the column and the CHECK, so the ordering works.
- Three CHECKs with overlapping predicates on one table, one bad row: all three mark. The override scan lifts no fact from a sibling CHECK that is still verified.
- A child FK judged against a parent whose own CHECK the same batch breaks: no false mark.
- The `ingestExternalRowWrite` path and an explicit caller transaction: both mark.

`buildChildSideFKChecks` does not gate on `pragma foreign_keys`, so the child-side judgement runs with the pragma off, as documented. `resolveChanges` running before `_ensureTransaction` changes only when an unknown-table or shape error is raised: earlier, with nothing to unwind. No defect found.

**Refactors.** Several pieces were factored out and checked against what they replaced:
- The derived-row validator's rebuild on `row-image-constraints.ts`: same OLD/NEW typing, same `sourceRelation`, same flat-row shape.
- `childStillReferencesOldKey` extracted from the RESTRICT check: same short-circuits and same probe SQL. Only the log text changed.
- `containsSubquery` / `isSubqueryNode`: no behaviour change.

No defect found.

**Error handling and resource cleanup.** Judging errors are caught in `breaks`, logged at warn and treated as broken, which keeps the "never refuse" rule. The marking calls themselves (`setConstraintVerification`, `_markConstraintsUnverified`) sit outside the catch, but they act only on live-record objects, so they have no reachable throw. Compiled existence-check slots close in `finally`, and the CHECK scan finalizes its statement in `finally`. No defect found.

**Fixed inline:**
- The `NOTE:` in `parentChangesOrphanChildren` now also covers the case the handoff listed as not noted in code: a second parent row equal to the old key under the FK's collation (a binary PK holding `'alice'` and `'ALICE'` with a NOCASE key). It is the same kind of false mark as a delete plus re-insert, and RESTRICT has the same semantics.

**Tests.**
- The four implementer tests each pin a separate documented behaviour, and all four were confirmed to fail without the checker. All kept.
- Added one: a CHECK that reads a mutation-context variable is judged without that conjunct. The doc states this rule, the logic branches on it, and nothing pinned it.
- No test added for the NOCASE re-key. It runs through the RESTRICT probe's shared code, which the FK collation sqllogic suites already cover.

**Docs.** `mv-ingestion.md` § Trust boundary matches the code, including both deviations. `module-capabilities.md` already points ingestion-seam writes at that section. The MV-021 entry in `invariants.md` names the new code. Its `guard:` still points at a rollback test, not a marking test. I did not add a second guard line because the file is 16 words under its 12,000-word cap, and `tickets/blocked/invariant-register-outgrows-word-cap.md` owns that problem. Once it is resolved, add `ingestion-constraint-verification.spec.ts` as a guard.

**Tripwires (not filed as tickets):**
- Per-batch compile and scan cost on a replica whose constraints still hold: already parked as a `NOTE:` on `markConstraintsBrokenByIngestedRows`. Not measured.
- `table_modified` fires mid-batch, and no test watches a store-backed maintained table re-plan between the mark and maintenance. Engine and sync suites pass. Conditional on a store-specific plan cache behaving differently, so recorded here only.
- Tables are judged one at a time in first-reported order, so a parent's CHECK facts are still trusted while a child reported earlier is judged. The probe above showed no false mark, and any effect could only err toward marking. No action.
- A CHECK containing a non-deterministic function, which the optimizer does not lift from, is still judged and may be marked. That errs toward marking. No action.

**Validation.**
- `corepack yarn workspace @quereus/quereus lint`: clean.
- `corepack yarn workspace @quereus/quereus test`: 11263 passing, 23 pending.
- `corepack yarn docs:check`: OK.

Not re-run: `@quereus/sync` tests (879 passing at implement; this review touched no source behaviour, only a comment) and `yarn test:store` (the specs drive the memory module only).

**Follow-on.** `constraint-trust-snapshot-bootstrap-checks-loaded-rows` can feed whole tables through `IngestedTableRows` as built. Its keys-only second pass will need the own-key step exported with a key filter, as the implement handoff noted.
