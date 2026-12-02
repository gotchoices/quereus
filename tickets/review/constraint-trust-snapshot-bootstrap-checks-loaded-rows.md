description: When a new sync replica loads a full snapshot, it writes rows straight into storage without going through the engine's checks. After the load, the replica now checks the loaded tables against their NOT NULL, CHECK and foreign-key rules and records any rule the data breaks, so the query optimizer does not rely on rules the snapshot data breaks.
prereq: constraint-trust-ingestion-seam-checks-reported-rows
architecture: docs/mv-ingestion.md#dml-replay-vs-the-ingestion-seam
files:
  - packages/quereus/src/core/ingested-row-verification.ts (new `markConstraintsBrokenByStoredRows` driver, `StoredTableName`, `storedRows`, `childrenOutside`; `markOwnForeignKeysBroken` gained an `include` filter)
  - packages/quereus/src/core/database.ts (public `Database.markConstraintsBrokenByStoredRows`, next to `refreshAllMaterializedViews`)
  - packages/quereus/src/runtime/utils.ts (`connectVTable(db, table)` extracted from `getVTable`, which now delegates)
  - packages/quereus/src/index.ts (exports type `StoredTableName`)
  - packages/quereus-sync/src/sync/store-adapter.ts (`finalizeBootstrap` calls the check before `refreshAllMaterializedViews`; `NOTE:` tripwire on cost)
  - packages/quereus-sync/src/sync/protocol.ts (doc of `bootstrapFinalize` / `bootstrapTables`)
  - packages/quereus-sync/test/sync/snapshot-bootstrap.spec.ts
  - packages/quereus/test/ingestion-constraint-verification.spec.ts
  - docs/mv-ingestion.md (bootstrap paragraph), docs/module-capabilities.md (§ Constraint verification state, "What unchecked statements mark")
----
Decided by Nathan Allan, 2026-12-02: option A of `constraint-trust-replicated-rows-at-the-ingestion-seam`. Under it, the ingestion seam checks reported rows and marks broken constraints unverified, never refusing them, and snapshot bootstrap, which skips the seam, checks once at its finalize step. This ticket built that finalize step.

## What was built

**Engine: `Database.markConstraintsBrokenByStoredRows(tables: readonly StoredTableName[])`**, where `StoredTableName` is `{ schemaName?, tableName }`. It reads as "mark", per the ticket. It holds the exec mutex for the whole run, calls `_ensureTransaction`, commits when the transaction is implicit, and rolls back an implicit transaction on throw. An empty list returns before taking the mutex. The driver lives in `ingested-row-verification.ts` beside the seam's checker:

- It resolves each name with `_findTable`. An unknown table is skipped with a `log` line, and a maintained table is skipped (its refresh checks its rows).
- First pass: it feeds `markConstraintsBrokenByIngestedRows` one entry per listed table, with `images` = all stored rows, `priorImages` empty and `parentChanges` empty. So the passes are NOT NULL, then each CHECK, then the table's own foreign keys, with no parent-side probe.
- Second pass: `childrenOutside` uses `getReferencingForeignKeys`, read after the first pass, to find each table that is **not** listed and **not** maintained but declares a foreign key into a listed table. For each such table it runs `markOwnForeignKeysBroken` over that table's stored rows, with an `include` filter that keeps only keys whose referenced table is listed. Tables are matched by lowercased `schema.table`, not by object identity, because the first pass's marks replace the listed tables' records.

**Deviation from the ticket's design: rows are read from the module, not through `select *`.** The ticket proposed reading rows through a prepared `select * from <table>` statement. I did that first, and the engine's representation-strict mode (`QUEREUS_REPR_STRICT`, run by `yarn check` as `test:repr-strict`) failed. During the NOT NULL pass the column is still verified, so the statement announces it `NOT NULL` and then returns the stored NULL. That breaks the statement's own type announcement. So `storedRows` now connects to the table's module directly (`connectVTable`, then `vtab.query(makeFullScanFilterInfo())`, then disconnect), the same full-scan pattern `ANALYZE` uses. This read sits below the planner, so no declared constraint can fold a row out of it, and no statement announces anything. `connectVTable` is `getVTable`'s body taking a `Database` in place of a `RuntimeContext`; `getVTable` delegates to it, so it still adopts the connection already registered for the table (reads see the open transaction's writes). A module without `query()` makes the read throw `UNSUPPORTED`. In the NOT NULL step that propagates and fails the finalize, which the transfer retries. In the CHECK and foreign-key steps the existing `breaks()` wrapper turns it into a mark.

**Sync adapter.** `finalizeBootstrap` now calls `db.markConstraintsBrokenByStoredRows(bootstrapTables → { schemaName, tableName })` **before** `refreshAllMaterializedViews()`. A throw propagates exactly as a refresh failure does, so the checkpoint survives for a retry. A `NOTE:` tripwire sits at the call: if finalize is slow on large snapshots, swap the per-row parent lookup for a set-based orphan scan per key. The adapter's header comment and `protocol.ts` docs were updated.

**Docs.** In `docs/mv-ingestion.md`, the bootstrap paragraph now names the method and says why the check runs once at finalize and before MV convergence, that a failed finalize keeps its marks and the retry re-checks only constraints still verified, and states the accepted window: a bootstrap flush writes outside any mutex hold, so a statement between a flush and the finalize may use a plan that trusts a constraint the loaded rows break. That is the same window already accepted for watches and MVs. In `docs/module-capabilities.md`, § Constraint verification state now says that whole tables a host wrote without reporting them are checked by the same code through this method.

## Tests

- `packages/quereus-sync/test/sync/snapshot-bootstrap.spec.ts`, *"finalize marks a foreign key the loaded rows break, judging children against parents from later flushes"*. This streams a snapshot whose child table `c` (100 rows, one flush) arrives before parent `pb` (a later flush). One child row references a missing `pa` row. After finalize, `foreign_key_info('c')` reports `pa → verified 0` and `pb → verified 1`. I confirmed the test fails with the finalize call removed.
- `packages/quereus/test/ingestion-constraint-verification.spec.ts`, *"the whole-table check judges every stored row, and the keys an unlisted table declares into a listed one"*. I added this although the ticket said no engine test, because it is the only coverage of two branches: the NOT NULL arm over a whole-table read (under `test:repr-strict`, a regression back to a planned `select *` read fails here) and the second pass over an unlisted child. A reviewer may judge it redundant.

Runs: `corepack yarn workspace @quereus/quereus test` gave 11264 passing. `corepack yarn test:repr-strict` gave 11274 passing. `@quereus/sync test` gave 880 passing. `@quereus/sync-coordinator test`, which runs real snapshot bootstraps end to end, gave 141 passing. `@quereus/quereus lint`, the sync `typecheck` and `docs:check` are all clean. I did not run `test:store`; `test:fork-strict`, `test:context-strict` and `test:columns-strict` were run only on a scratch spec covering this method, and all passed.

## For the reviewer: known gaps and things to probe

- **Virtual generated columns.** `vtab.query()` returns what the module stores. The engine appears to compute generated values on write and store them, so the module row should equal `select *`. I did not pin this. A NOT NULL or CHECK on a `VIRTUAL` generated column, over rows a bootstrap wrote, is the case to look at.
- **A child table not listed but maintained** is skipped in the second pass. Its refresh, which runs right after, checks its foreign keys; with `foreign_keys` on, a violation there *fails* the refresh. That is existing refresh behaviour, not introduced here.
- **Only keys into listed tables** are checked on unlisted children. An unlisted child's keys into other unlisted tables are out of scope by design.
- **Retry idempotence** (a failed finalize after marking) was checked by reading the code only: marks stay, and already-unverified constraints are skipped.
- The NOT NULL step has no `breaks()` wrapper (unchanged from the prereq), so a read failure there propagates instead of marking. That is right for the seam, whose images are in-memory arrays. Here the read can fail, so decide whether it should mark every NOT NULL column instead of failing the finalize.
