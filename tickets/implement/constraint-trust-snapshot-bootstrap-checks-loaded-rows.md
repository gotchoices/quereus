description: When a new sync replica loads a full snapshot, it writes rows straight into storage without going through the engine's checks. After the load, check the loaded tables against their NOT NULL, CHECK and foreign-key rules and record any rule the data breaks, so the query optimizer does not rely on rules the snapshot data breaks.
prereq: constraint-trust-ingestion-seam-checks-reported-rows
architecture: docs/mv-ingestion.md#dml-replay-vs-the-ingestion-seam
files:
  - packages/quereus-sync/src/sync/store-adapter.ts (`finalizeBootstrap` ~:369 — call the new check before `refreshAllMaterializedViews`)
  - packages/quereus/src/core/ingested-row-verification.ts (built by the prereq — the checker this feeds with whole-table rows)
  - packages/quereus/src/core/database.ts (new public method beside `refreshAllMaterializedViews` ~:3473, same mutex and implicit-transaction pattern)
  - packages/quereus-sync/test/sync/snapshot-bootstrap.spec.ts
  - packages/quereus/test/ingestion-constraint-verification.spec.ts (added by the prereq)
  - docs/mv-ingestion.md (the bootstrap paragraph already states the rule), docs/module-capabilities.md
----
Decided by Nathan Allan, 2026-12-02: option A of `constraint-trust-replicated-rows-at-the-ingestion-seam`, under which the seam checks reported rows and marks broken constraints unverified, never refusing. That decision also asked that snapshot bootstrap, which skips the seam, check once at its finalize step. This ticket builds that step. docs/mv-ingestion.md (§ DML replay vs. the ingestion seam, the "Snapshot bootstrap" paragraph) already states it.

## Background

A snapshot bootstrap (`ApplyToStoreOptions.bootstrap`) writes whole tables straight to storage, flush by flush, in no particular table order (children may arrive before parents), and skips the ingestion seam entirely. Once every flush has landed, the adapter gets one `bootstrapFinalize` call carrying the bootstrapped `{ schema, table }` list. Today that call refreshes every materialized view and fires coarse watch invalidations. The snapshot is one origin's converged state, and that state can itself hold merged rows that break a constraint (the origin may know this, but verification state is never sent to peers). So the bootstrapped replica would start out trusting constraints its rows break.

Checking per flush would mark every foreign key whose parent arrives in a later flush. Checking once at finalize, over the complete tables, does not.

## Design

**Engine: a public whole-table entry.** Add `Database.checkStoredRowsAgainstConstraints(tables: readonly { schemaName?: string; tableName: string }[]): Promise<void>`. Name it as you see fit, but it must read as "check and mark", never "verify". It holds the exec mutex for its whole run and uses the seam's transaction handling (`_ensureTransaction`, then commit when implicit). Like `refreshAllMaterializedViews`, it must not be called from inside statement execution. Given no tables, it is a no-op: no mutex, no transaction.

For each listed table (skip unknown tables with a log line, and skip maintained tables), feed the prereq's checker with the table's own rows as the images. Use a plain `select * from <table>` with no predicate, so no declared constraint can fold the read, wrapped as a `RestorableRows` thunk. The checker then runs NOT NULL, CHECK (one override scan per CHECK, each re-running the thunk; this streams rather than holding the table in memory) and the table's own foreign keys (child side), with no parent-side work: there are no deletes.

Then, for each table that is **not** in the list but declares a foreign key into a listed table (from `getReferencingForeignKeys`), run the child-side check for just those keys over that table's full rows. A local-only table can reference a synced one whose rows the snapshot replaced.

Constraints already unverified are skipped, as in the seam.

**Sync adapter.** In `finalizeBootstrap`, call the new method with `options.bootstrapTables` **before** `refreshAllMaterializedViews()`. Marking first means each materialized view's refresh plans against the final state (a body that eliminated a join through a now-unverified foreign key is re-planned before it is rebuilt). A throw propagates exactly as a refresh failure does, and the snapshot checkpoint survives for a retry. A retry is idempotent, because marks only ever add doubt.

## Edge cases & interactions

- **Children before parents across flushes.** These are handled by checking only at finalize. Verified by the sync test below.
- **A finalize that fails after marking.** The marks stay, and the retry re-checks (already-unverified constraints are skipped). Verified by inspection.
- **Cost.** One full scan per bootstrapped table for NOT NULL and foreign keys, one full scan per CHECK, and one compiled parent-existence evaluation per child row per foreign key. This is the same order of work as the bootstrap's own writes. Not measured. Leave a `NOTE:` tripwire at the call in `finalizeBootstrap`: if bootstrap finalize shows up slow on large snapshots, swap the per-row parent evaluation for one set-based orphan scan per key (that scan needs a way to keep a self-referencing key's parent read off the override).
- **A non-bootstrapped child of a bootstrapped parent.** Covered by the second pass above. Verified by inspection.
- **Concurrency.** The check runs under the exec mutex, so no statement runs mid-check. Bootstrap flushes write outside any hold (documented), so a statement between a flush and finalize can run with a plan that trusts a constraint the loaded rows break. This is the window the existing bootstrap contract already accepts for watches and materialized views. Note it in the bootstrap paragraph of docs/mv-ingestion.md. Verified by inspection.
- **Global assertions.** Unchanged: finalize still evaluates none (settled contract).

## Tests

- In `packages/quereus-sync/test/sync/snapshot-bootstrap.spec.ts`: bootstrap a snapshot whose child table holds a row referencing a missing parent, plus a second foreign key whose parent arrives in a later flush. After finalize, `foreign_key_info` reports `verified = 0` for the first key and `verified = 1` for the second. One case covers both the wiring and the reason for checking at finalize instead of per flush.
- Nothing more at the engine layer. The checker's per-constraint behaviour is pinned by the prereq's tests, and this ticket only feeds it different rows.

Run `corepack yarn workspace @quereus/quereus test`, `corepack yarn workspace @quereus/sync test`, and `corepack yarn docs:check`.

## TODO

- Add the public whole-table check method on `Database` (mutex, implicit transaction, own rows as `RestorableRows`, plus the second pass over referencing child tables).
- Call it first in `finalizeBootstrap`, with the `NOTE:` tripwire.
- Add the sync bootstrap test.
- Update the bootstrap paragraph in docs/mv-ingestion.md (the concurrency window) and docs/module-capabilities.md § Constraint verification state if it lists what marks.
