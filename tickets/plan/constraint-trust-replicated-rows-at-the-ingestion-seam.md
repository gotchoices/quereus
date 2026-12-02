description: Rows that arrive by sync, or that a host writes straight into storage, are never checked against NOT NULL, CHECK or foreign-key rules, and a sync merge can produce rows that break them; the query optimizer still trusts those rules, so some queries silently leave such rows out. Someone has to decide how the engine finds out which rules such rows may break.
prereq: constraint-trust-check-and-foreign-key-readers
architecture: docs/mv-ingestion.md#trust-boundary
files:
  - packages/quereus/src/core/database-external-changes.ts (`ingestHoldingMutex` ~:166 — capture, maintenance, FK actions; RESTRICT suppression ~:179; child-side existence deliberately unchecked ~:234)
  - packages/quereus-sync/src/sync/store-adapter.ts (~:245 — the in-tree caller; writes rows to storage, then reports them through `ingestExternalRowWrite`; snapshot bootstrap skips the seam)
  - packages/quereus/src/schema/manager.ts (`setConstraintVerification`, `_markConstraintsUnverified`)
  - docs/mv-ingestion.md (§ Trust boundary, invariant MV-021; the sync adapter paragraph ~:88)
needs: decision
question: How should the engine learn which NOT NULL, CHECK and foreign-key rules rows written through the ingestion seam (sync, direct host writes) may break?
options:
  - A: The seam checks each reported row against those rules after the batch is written, and marks broken rules unverified; it never refuses. → plan
  - B: The seam marks every rule of each table a batch writes unverified, without checking. → plan
  - C: The caller reports through `setConstraintVerification`; the engine builds nothing, and quereus-sync gets its own plan to report. → plan
  - D: Change nothing; replicated rows that break a rule keep producing wrong answers for some queries. → complete
recommend: A — correct without the caller's help, and a clean replica keeps its optimizations.
if-nothing: Synced databases keep the wrong-result bug for merged rows; nothing else waits on this.
reversible: yes — the seam's policy is internal; switching later changes only which rules start unverified.
confidence: low — the per-row checking cost on large sync batches was not measured.
checked: 2026-12-02
decision: A
decided: Nathan Allan, 2026-12-02
----
**Blocked — category (a): the architecture is silent on a question of consequence.** Invariant MV-021 says the ingestion seam "trusts its origin and re-validates nothing", which was written to stop the seam from *refusing* a replicated row. It says nothing about whether the engine may still *record* that a row was not checked. It unblocks when the maintainer picks an option.

## Background, for a reader with no context

The engine now records, per NOT NULL column, CHECK and foreign key, whether the rows stored now are known to satisfy it, and the optimizer only draws conclusions from rules known to hold (`constraint-trust-check-and-foreign-key-readers`). Ordinary statements written with checking off mark what they skip (`constraint-trust-marks-unchecked-dml-writes`).

The ingestion seam (`Database.ingestExternalRowChanges` / `ingestExternalRowWrite`) is how a host reports rows it wrote to storage itself — an inbound sync batch above all — so that maintained tables, watches and (optionally) foreign-key actions still run. It re-validates nothing, and RESTRICT is suppressed for the batch. `docs/mv-ingestion.md` explains why sync must not be refused: "column-level LWW merge produces row states no origin ever validated (merged rows can violate multi-column CHECKs; column changes arriving early create PK+nulls partial rows that NOT NULL re-validation would reject …)", and snapshot bootstrap writes children before parents. A parent deleted on one peer while a child is inserted on another leaves an orphan after both sync.

So replicated rows do break rules, and today the optimizer does not know. Measured 2026-12-01 on v5.8.0: reporting an insert of `(2, null)` into `src (id integer primary key, v text)` through `ingestExternalRowChanges` carries the NULL into `mt (id integer primary key, v text) maintained as select id, v from src`; afterwards `select id from mt where v is null` returns no row while `select count(*), count(v) from mt` returns 2, 1.

## The options

**A — check and mark (recommended).** After the batch's rows are written (the sync adapter writes every table's rows before the seam runs, so parents that arrive later in the same batch are already there), the seam checks each reported insert/update image against the table's NOT NULL columns, CHECKs (row-invariant ones; one evaluation per row) and child foreign keys (one parent probe per FK per row), and each delete or key update against foreign keys that reference the table (one child probe per FK per row, since RESTRICT is suppressed). Each rule a row breaks is marked unverified, before the batch's maintained-table effects run. Nothing is refused, so MV-021 stands. Cost: about what an ordinary statement pays for enforcement, on every inbound row; not measured. Snapshot bootstrap, which skips the seam, would check once at its finalize step (or mark everything it loaded, if that is simpler). A rule broken by an early-arriving partial row stays unverified after the rest of the row arrives, until re-verification (`constraint-trust-how-a-constraint-is-verified-again`).

**B — mark everything written.** Safe by construction and cheap per row. But an active replica would mark almost every rule unverified after its first batch and lose foreign-key join elimination, semi/anti-join folds and CHECK-based filter folding on every replicated table, until re-verified — and with ongoing sync, re-verification would be undone by the next batch.

**C — the caller reports.** Keeps the seam as documented (the caller vouches for its rows) and puts a documented obligation on every caller to call `setConstraintVerification` before its storage write. `quereus-sync`, the in-tree caller, would then need its own plan to do A or B on its side; other hosts that write storage directly would each have to. A host that forgets gets wrong answers.

**D — change nothing.** Wrong answers for some queries over merged rows remain possible on every synced database.

## What happens if nothing is decided

Ordinary statements are covered by the other tickets; only the seam's rows stay trusted. Nothing else in the chain waits on this.

## How reversible is this

Fully: the policy lives inside the seam (A, B) or in the caller (C). Moving between them later changes which rules start unverified after the next batch.
