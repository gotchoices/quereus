description: When an application declares a maintained table whose stored rows already exist and its storage module vouches that those rows are current, register the table without recomputing every row from its sources. Review the new adopt path, its safety checks, and one addition to what the vouching string covers.
prereq: derivation-stamp-staged-by-full-rederivation
architecture: docs/mv-backing-host.md
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`createMaintainedTable`, `backingVouchesForRows`, `sourcesAllowAdopt`, `adoptMaintainedDerivation`, `validateAdoptedForeignKeys`, `registerAdoptedDerivation` / `revertAdoptedDerivation` shared with `adoptMaterializedView`, `scanDeclaredConstraintsOverContents` split out of `validateDeclaredConstraintsOverContents`)
  - packages/quereus/src/schema/derivation-stamp.ts (new `sourceDefinitions` input)
  - packages/quereus/src/schema/derivation.ts (`splitQualifiedSourceName`)
  - packages/quereus/src/core/database-transaction.ts (`hasChangeLogEntry`), packages/quereus/src/core/database.ts (`_transactionWroteTable`)
  - packages/quereus/src/vtab/backing-host.ts (obligation 1 wording)
  - packages/quereus/test/util/stamp-keeping-module.ts (reopen harness), packages/quereus/test/derivation-stamp.spec.ts
  - docs/mv-backing-host.md (§ Derivation stamp table, new § Adopt on create), docs/materialized-views.md, docs/module-authoring.md
----
## What was built

`create table … maintained as` now chooses between **adopt** and the existing **verify-by-diff attach** right after `sm.createTable(stmt, true)`. `backingVouchesForRows` adopts only when all six gates hold (cheap ones first, stamp last):

1. not a schema unwind (`db._isSchemaUnwinding()`);
2. `sourcesAllowAdopt`: the table itself has no change-log entry in the open transaction; every source table exists, is in the same module (case-insensitive), is live if it is maintained (`isMaintenanceLive`), and has no change-log entry (`Database._transactionWroteTable` → `TransactionManager.hasChangeLogEntry`, the key set of `getChangedRowCounts`, so cancelled-out writes still count). The `captureChanges: false` `NOTE:` sits here;
3. `tryResolveBackingHost` resolves and `keepsDerivationStamps(host)`;
4. `computeDerivationStamp(db, { ...table, derivation: buildTableDerivation(def, shape) }, shape)` is defined and equals `await host.readDerivationStamp()`. `shape` is the one `createMaintainedTable` planned before the table registered (comment at the call site explains why a self-reference cannot match a stored stamp).

`adoptMaintainedDerivation`: self-reference + cycle checks → `registerAdoptedDerivation` (attach derivation, link covered UNIQUE, `registerMaterializedView` with revert-to-plain on throw — the same tail `adoptMaterializedView` now uses) → foreign-key scan of the stored rows when the table declares one and `foreign_keys` is on (accepted-tradeoff `NOTE:` there) → `materialized_view_added` → coarsening warning → log line. Stages nothing, records nothing in the change log, cascades nothing. `createMaintainedTable`'s existing catch drops the table on any failure, as for attach.

## Deviations from the ticket — please weigh

- **Added a stamp input, `sourceDefinitions`** (canonical DDL of every source table and source view, sorted). Without it adopt was unsound for the very modules it targets: a catalog-less module re-declares sources each session over the same stored rows, so a source column's collation the body only filters on (`where v = 'a'`, BINARY → NOCASE), or a view's body, could change while every existing stamp input stayed equal (built-in collations are omitted from the `collations` token list; `sources` lists names only). Before this ticket nothing read stamps, so the gap was dormant; adopt made it reachable. Cost: any source declaration change, relevant or not (tags, an unrelated column), forces one recompute. `format` stays `1` (no release has shipped stamps). Docs table updated.
- **No savepoint around the adopt foreign-key scan.** The ticket said "inside a savepoint, as attach does"; the scan is read-only (an orphan-scan query), so there is nothing to roll back but the catalog, which `revertAdoptedDerivation` handles. Comment on `validateAdoptedForeignKeys` says so.
- **Obligation 1 wording** (`backing-host.ts`, docs): now says explicitly that a `replaceContents` counts as a committing write for the "void every non-live stamp" rule. The "why no adopt ledger" argument relies on it for a `create materialized view` upstream filled in the same transaction (that fill never reaches the change log, so gate 5 cannot see it; its immediate commit must void downstream stamps).
- **Invariant MV-024 not extended.** I tried adding the create-time adopt path to it; `scripts/check-docs.mjs` rejects it (one guard line per invariant, 120-word body cap, invariants.md 17 words under its 12,000 cap). Reverted. A reviewer may want a separate invariant or to leave it in mv-backing-host.md only.
- `splitQualifiedSourceName` replaces two inline copies of the same split in this file (cycle check, covered-UNIQUE link). Other copies elsewhere were left alone.

## Known gaps / where to push

- **`foreign_keys` off at adopt**: no scan and no `markForeignKeysUnscanned`, so a declared foreign key stays verified over rows nobody checked this session. This matches the attach path when its diff writes nothing (same lamina reopen, same outcome today), but adopt makes it the common case. Decide whether adopt should mark the keys unverified when the pragma is off and the table holds rows.
- **Gate 3 needs the host to resolve right after `createBacking`/`create`.** A module that materializes its host only in `ensureBackingForAttach` never adopts (it silently takes the verify path). Documented in mv-backing-host.md and module-authoring.md; relay to lamina.
- Untested, inspection only: registration-gate failure on adopt (revert + drop), foreign-key violation during the adopt scan, the explicit `maintained (cols)` form, a replicating host, rollback of a transaction that adopted, `create table if not exists` over an existing table.
- The adopted record's `definition` equality with the attach path's stamped `live` record (the prereq review's open point) is covered by the round-trip test passing.

## Tests added (all in `test/derivation-stamp.spec.ts`)

- *changes when the declaration of a source the body only filters on changes* — pins `sourceDefinitions` (fails with the input emptied; checked).
- *serves the stored rows without running the body, and re-runs it when a function version changes* — reopen round trip: body function not called, rows served, table live and maintained afterwards, stamp untouched; version bump → body runs and a new stamp commits.
- *re-runs the body of a table that went stale before the reopen* — join eliminated through a foreign key, orphan inserted with `foreign_keys = off` → table stale → harness voids the stamp at that commit → reopen runs the body.
- *adopts a chain declared in one transaction, and re-derives past an upstream that changed in it* — MV-over-MV in one `begin … commit`: both adopt; then with the upstream's function changed, the upstream verifies with changes and the downstream (whose own stamp still matches) verifies too and serves the new values. Fails with gate 5's source check removed (checked).

Harness (`test/util/stamp-keeping-module.ts`): `StampDisk` (rows + stamps per table), seeding on `create` through the inner memory host, `snapshot(db)`, and obligation 1 implemented by a data-change emitter that voids every non-live stamp at each committing write and in `replaceContents`.

## For relay to SiteCAD (lamina tickets `lamina-backing-carries-a-derivation-stamp`, `entity-tags-persist-in-the-scenario-store`)

- `BackingHost.readDerivationStamp(): Promise<string | undefined>` (committed only) and `BackingHost.stageDerivationStamp(conn, stamp: string | undefined): void` (`undefined` voids at commit); both or neither.
- `Database.isMaintenanceLive(schemaName, tableName): boolean` — void a stored stamp at any commit that writes a source while this is false; `replaceContents` counts.
- `getBackingHost` must resolve right after `createBacking`, or adopt is never considered.
- Every source must be in lamina's module; any change to a source's or view's declaration between sessions forces one recompute.

## Validation

- `yarn workspace @quereus/quereus run lint` — clean.
- `yarn workspace @quereus/quereus run test` — 11269 passing, 23 pending, 0 failing.
- `yarn build` — ok. Remaining workspaces (`yarn test:scripts` + `workspaces foreach … run test` excluding quereus) — all passing.
- `yarn test:store` — 11262 passing, 30 pending, 0 failing.
- `node scripts/check-docs.mjs` — Docs OK.
