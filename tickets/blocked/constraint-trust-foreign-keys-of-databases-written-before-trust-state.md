description: The engine is about to remember, for each foreign key and CHECK, whether the stored rows are known to satisfy it, so that rows written with checking switched off stop producing wrong query results. A database saved by an older version has no such record. Someone has to decide whether its rules are assumed good, as today, or assumed unknown until checked.
prereq: constraint-trust-marks-unchecked-dml-writes, constraint-trust-marks-unchecked-maintenance-writes, constraint-trust-alter-carries-and-marks-state
architecture: docs/module-capabilities.md
files:
  - packages/quereus-store/src/common/store-module-catalog.ts (catalog entries are generated DDL text; `saveTableDDL` :168; compare-write on `table_modified` :196)
  - packages/quereus-store/src/common/key-builder.ts (`\x00meta\x00{name}` entries — `clean_shutdown`, `stale_mvs` — :277-316)
  - packages/quereus-store/src/common/store-module-schema-sync.ts (`rehydrateCatalog` :131)
  - packages/quereus/src/schema/constraint-builder.ts (`validateForeignKeyOverExistingRows` :717, `validateChecksOverExistingRows` :587)
  - tickets/implement/constraint-trust-marks-unchecked-dml-writes.md (carries the wrong-result reproduction)
needs: decision
question: When a stored database written before verification state existed is opened, are its foreign keys and CHECKs treated as verified or as unverified?
options:
  - A: Verified, as today; rows orphaned in the past keep giving wrong answers to some queries until someone validates.
  - B: Unverified until one validating scan per constraint passes, run at the first open, then recorded.
  - C: Unverified until the user validates explicitly; nothing scans on its own.
recommend: B — it is the only option that is both correct without user action and fast again afterwards.
if-nothing: Databases saved by an older version keep trusting every rule, so rows orphaned in the past can still give wrong answers.
reversible: yes — the default is one branch at catalog load; a later release can switch it and re-scan or re-trust at next open.
confidence: low — the scan's cost on a large stored database was not measured, and how many databases ever ran with checking off is unknown.
checked: 2026-12-30
----
**Update 2026-12-30:** the prerequisites have landed, and the wrong result after a reopen was reproduced at v6.5.0. Saving the state is split off to `bug-reopened-store-forgets-which-rules-are-unverified`, which treats a database without the record as option A does today. Only that default is still asked here.

**Blocked — category (a): the architecture is silent on a question of consequence.** It unblocks when a maintainer picks an option. Answering sends this ticket to `plan/`, where it becomes the plan for the persistence arm of the per-constraint verification work (planned under `constraint-trust-check-and-foreign-key-state`, now split into the tickets in its `prereq:`).

## Background, for a reader with no context

The optimizer treats a declared foreign key as proof that every child row has a parent, and a declared CHECK as proof about every row. Rows written while `pragma foreign_keys` is off, or loaded by `@quereus/bundle`'s importer (which switches it off while loading), can break a foreign key; the reproduction in `constraint-trust-marks-unchecked-dml-writes` shows a query that then returns 0 where the answer is 1. The planned fix records per constraint whether the stored rows are known to satisfy it ("verified"), marks a foreign key unverified when unchecked rows are let in, and lets the optimizer conclude things only from verified constraints.

The orphaned rows outlive the session, so for a database kept by the store module the record has to be saved with it. Read from the code at v5.8.0: the store saves each table as generated `create table` text, which has nowhere to put this record, and it must not go into that text (the text is compared by `apply schema`, hashed, and sent to sync peers, while this record is a fact about one install's rows). The store does already keep small non-DDL records beside the catalog (`clean_shutdown`, `stale_mvs`) and already rewrites catalog entries when a table's record changes.

## Proposed mechanism (independent of the option chosen)

One store-wide record, `constraint_verification`, in the existing `\x00meta\x00` family: for each table, the names of its unverified CHECKs and foreign keys and its unverified NOT NULL columns. Written when a table's state changes, in the same atomic batch as, or before, the rows that caused the change, so a crash cannot leave an orphan behind a constraint still recorded as verified. Read at catalog load and applied to the registered tables before any statement runs. Absent for a table that the record does not mention: verified. **The record itself being absent is the case this ticket asks about**: that is a database written before the record existed.

## The options

**A — verified, as today.** No scan, no slowdown, and no behaviour change for existing databases. A database that already holds orphans keeps the wrong answers until someone runs a validation (see `constraint-trust-how-a-constraint-is-verified-again`). `docs/bundle.md` § Verification and `docs/optimizer-fd.md` already warn that the optimizer assumes foreign keys hold.

**B — unverified, validated once at first open (recommended).** On loading a catalog with no record, mark every foreign key and CHECK unverified, then validate each (one anti-join scan per foreign key, one table scan per CHECK) and record the result. Constraints that pass are trusted from then on; ones that fail stay unverified and the queries over them are correct. The cost is a one-time scan per constraint per database, paid at the first open after upgrading. Not measured. If the scan must not block the open, it can run after it, with the constraints unverified meanwhile.

**C — unverified until validated explicitly.** Correct immediately, and no hidden scan. Every existing database silently loses foreign-key and CHECK based optimizations (join elimination, semi- and anti-join folds, CHECK-based filter folding) until its owner learns to run a validation. There is no user-facing notice channel to tell them (`tickets/blocked/feat-experimental-feature-runtime-notice.md`).

NOT NULL is not part of the question: the store module scans or backfills on every path that sets NOT NULL over existing rows, so a stored NOT NULL is verified unless a host says otherwise.

## What happens if nothing is decided

The state can be built but not saved. A reopened database would trust every constraint again, and the wrong-result reproduction would pass in one session and fail after a restart.

## How reversible is this

Fully. The choice is one branch taken when a catalog without the record is loaded. Switching from A to B later runs the scan at the next open; switching from B or C to A later re-trusts at the next open.

## Arm: detaching a maintained table with unverified NOT NULL columns (appended 2026-12-02 by the planner of `constraint-trust-check-and-foreign-key-state`)

`alter table … drop maintained` still refuses while a maintained table holds a NULL in a column whose NOT NULL its body does not verify (`assertDetachKeepsNotNullTrue`, `runtime/emit/materialized-view-helpers.ts` ~:1599). Once the state is persisted, detach should instead copy `derivation.unverifiedNotNull` onto the detached record's columns as `notNullUnverified` and drop the refusal. It waits on persistence because a store-hosted detached table would otherwise read as verified after a reopen. FK and CHECK state already ride on the record (`constraint-trust-alter-carries-and-marks-state`). Whichever option is chosen, the record proposed above must hold NOT NULL column state as well as CHECK and FK state, and be written before or with the rows that caused a change (the engine marks before the first unchecked row reaches the module).
