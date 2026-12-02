description: Rows that arrive by sync, or that a host writes straight into storage, are never checked against NOT NULL, CHECK or foreign-key rules, and a sync merge can produce rows that break them. The query optimizer still trusts those rules, so some queries silently leave such rows out. Option A (check each reported row, mark each broken rule unverified) was built and reviewed, then reverted before 5.9.0: without persisted trust state and re-verification it fixes answers only until the next reopen, at an unmeasured cost on every sync batch.
prereq: constraint-trust-foreign-keys-of-databases-written-before-trust-state, constraint-trust-how-a-constraint-is-verified-again
architecture: docs/mv-ingestion.md#trust-boundary
files:
  - packages/quereus/src/core/database-external-changes.ts (`ingestHoldingMutex` — capture, maintenance, FK actions; RESTRICT suppression; child-side existence deliberately unchecked)
  - packages/quereus-sync/src/sync/store-adapter.ts (the in-tree caller: writes rows to storage, then reports them through `ingestExternalRowWrite`; snapshot bootstrap skips the seam)
  - packages/quereus/src/schema/manager.ts (`setConstraintVerification`, `_markConstraintsUnverified`)
  - docs/mv-ingestion.md (§ Trust boundary, invariant MV-021)
----
Decided Nathan Allan, 2026-12-02: option A, check each reported row after the batch is written and mark broken rules unverified, never refusing. Then, the same day: revert and park until trust state persists and a rule can be re-verified.

## The defect

Measured 2026-12-01 on v5.8.0: reporting an insert of `(2, null)` into `src (id integer primary key, v text)` through `ingestExternalRowChanges` carries the NULL into `mt (id integer primary key, v text) maintained as select id, v from src`. Afterwards `select id from mt where v is null` returns no row, while `select count(*), count(v) from mt` returns 2, 1. Sync produces such rows legitimately: column-level last-writer-wins merge can produce rows no origin validated, a column change can arrive before the rest of its row, snapshot bootstrap writes children before parents, and a parent deleted on one peer while a child is inserted on another leaves an orphan. `docs/mv-ingestion.md` explains why the seam must never refuse these rows.

## Why it was parked

Marking a rule unverified makes the optimizer stop drawing conclusions from it, so queries over the bad rows answer correctly. But:

- **The mark is lost on reopen.** Trust state is not persisted; a table registered from catalog DDL starts fully verified. Prereq `constraint-trust-foreign-keys-of-databases-written-before-trust-state` covers persisting it.
- **The mark never clears.** A rule broken only for a moment, by a partial row that the next batch completes, stays unverified for the life of the registered table, and with ongoing sync the replica tends towards trusting nothing. Prereq `constraint-trust-how-a-constraint-is-verified-again` covers re-verification.
- **Cost unmeasured.** The checks compile and run per batch on every replica, including ones whose rules all hold. Measure on a large sync batch before shipping.
- **Nobody is told.** The application sees no event and the data is not repaired. When this is re-planned, consider a violation report (which rows broke which rule) so the application can repair the data. That is the step that fixes the data rather than only the answers.

## The reverted implementation

Built and reviewed on 2026-12-02, then reverted in `revert: park ingestion-seam constraint marking (option A) until trust state persists`. To restore it, revert that commit. It contains:

- `ticket(plan): constraint-trust-replicated-rows-at-the-ingestion-seam`: the spec text for `docs/mv-ingestion.md` § Trust boundary, MV-021 in `docs/invariants.md`, `docs/module-capabilities.md` and `docs/materialized-views.md`.
- `ticket(implement)` / `ticket(review): constraint-trust-ingestion-seam-checks-reported-rows`: `core/ingested-row-verification.ts`, which checks each reported insert/update image against NOT NULL, row-invariant CHECKs and child FKs, and each delete or key update against referencing FKs. Also `core/row-image-constraints.ts`, shared with the derived-row validator. The review found no defect. Its tripwires: per-batch compile and scan cost, unmeasured; `table_modified` fires mid-batch.
- `ticket(implement): constraint-trust-snapshot-bootstrap-checks-loaded-rows`: quereus-sync's snapshot bootstrap, which skips the seam, checks the loaded rows once at finalize. Its review was cut off partway and must be redone.

The engine has changed since, so expect conflicts.

## TODO

- Once both prereqs land, re-plan: restore the reverted commit or re-derive it, add the violation report if wanted, and measure the cost on a large sync batch.
