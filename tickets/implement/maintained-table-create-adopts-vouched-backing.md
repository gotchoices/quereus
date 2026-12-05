description: When an application declares a maintained table whose stored rows already exist and its storage module vouches that those rows are current, register the table without recomputing every row from its sources. Today the engine always recomputes and compares, a cost that grows with the data on every open.
prereq: derivation-stamp-staged-by-full-rederivation
architecture: docs/mv-backing-host.md
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`createMaintainedTable` ~1760, `adoptMaterializedView` ~766, `attachMaintainedDerivation` ~1203 for what attach does after registering, `assertNoDerivationCycle` ~883, `hasApplicableConstraints` ~1000, `validateDeclaredConstraintsOverContents` ~1073, `warnKeyCoarsening` ~633)
  - packages/quereus/src/schema/manager.ts (`tryAdoptPreExistingBacking` ~3736 — the catalog-import analogue of these gates)
  - packages/quereus/src/core/database-transaction.ts (`getChangedBaseTables` ~882 and the per-table count method beside it that keeps cancelled-out writes)
  - packages/quereus/src/schema/derivation-stamp.ts (from the prereq — `computeDerivationStamp`)
  - packages/quereus/src/vtab/backing-host.ts (from the prereq — `readDerivationStamp`, `stageDerivationStamp`)
  - docs/mv-backing-host.md, docs/materialized-views.md (§ CREATE TABLE … MAINTAINED AS)
----
Filed from SiteCAD. Its storage module (lamina) keeps no Quereus catalog, so every session re-declares the schema with `apply schema` and each maintained table goes through `createMaintainedTable`: `createTable(stmt, preferBacking)` reaches the module's `createBacking`, which reuses the rows it stored, and then `attachMaintainedDerivation` runs the body over every source row and diffs ("verify by diff"). Measured in SiteCAD against 5.9.0 (5,000 source rows, 15,000 maintained rows, reopen): `apply schema` took 63–70 ms without the maintained table and 327–434 ms with it on lamina's durable backing. The adopt path below should bring the durable case close to the first figure.

The prereq gives the engine a derivation stamp (`computeDerivationStamp` — a string describing what the body computes, `undefined` when it cannot be described), the two optional `BackingHost` methods, `Database.isMaintenanceLive`, and staging of the stamp on every create, `set maintained` and `refresh`. This ticket reads it back on create.

## Adopt on create

In `createMaintainedTable`, after `sm.createTable(stmt, true)` (the declared-shape check has already run), decide between **adopt** and today's **attach** (`attachMaintainedDerivation`, verify by diff, which now also stages the stamp). Adopt only when every gate holds:

1. **Host vouches.** `tryResolveBackingHost(db, table)` resolves and implements both `readDerivationStamp` and `stageDerivationStamp`.
2. **Stamp matches.** `computeDerivationStamp(db, candidate, shape)` is defined and equals `await host.readDerivationStamp()`. `candidate` is the created table record with the derivation `buildTableDerivation(def, shape)` would attach, built as a plain object (`{ ...table, derivation }`) — nothing registered yet — so the stamp is computed from the same kind of record the attach path stamped. `shape` is the one `createMaintainedTable` already derived.
3. **Same-module sources.** Every table in `shape.sourceTables` exists and its `vtabModuleName` equals the table's (case-insensitive) — `tryAdoptPreExistingBacking`'s gate 4. A source in another module may have changed without this module seeing it, so the module's voiding cannot cover it.
4. **Maintained sources are live.** Every source that is itself a maintained table has `db.isMaintenanceLive(...)` true. A stale upstream's rows are behind its own sources.
5. **No pending source writes.** None of the sources, nor the table itself, appears in the current transaction's change log — use the per-table count that keeps tables whose writes cancelled out, not `getChangedBaseTables` (which drops them). A source written earlier in the same transaction (an `apply schema` that refilled an upstream maintained table, or application writes before the declaration) is not yet committed, so the module's commit-time voiding has not run; the stored stamp would still match rows that are already behind. Add a `NOTE:` at the check: external-change ingestion with `captureChanges: false` bypasses the change log, so a batch ingested into a source earlier in the same transaction is not seen here; if that combination is ever used during schema declaration, extend the check.
6. **Not unwinding.** `!db._isSchemaUnwinding()` — an undo re-creating a table takes the verify path.

This ticket replaces the ticket-as-filed's "every maintained source was adopted in this same apply" ledger with gates 4 and 5 plus host obligation 1 (in the prereq: the module voids a non-live table's stamp at the commit of any write to its sources, maintenance writes into a maintained source included). Together they are sound and strictly wider: an upstream that verified with zero changes, or whose changes committed before this declaration (voiding this table's stamp), is handled correctly without a session ledger.

**What adopt does** — a new `adoptMaintainedDerivation(db, table, def, shape)` sharing its registration tail with `adoptMaterializedView` (factor that tail out; keep the cycle and self-reference checks):

- `assertNoSelfReference`, `assertNoDerivationCycle(db, schemaName, name, shape.sourceTables)`;
- `sm.attachDerivation(schemaName, name, buildTableDerivation(def, shape))`, `linkCoveredUniqueConstraints`;
- `db.registerMaterializedView(maintained)` — runs the create-time gates (determinism, replicable, eligibility); on throw unlink, detach and rethrow (`createMaintainedTable`'s existing catch then drops the table, as it does for a failed attach today);
- **foreign keys**: when the table declares a foreign key and `foreign_keys` is on, run `validateDeclaredConstraintsOverContents` over the stored rows inside a savepoint, as attach does. A foreign key's parent need not be a body source, so the module's voiding does not cover a parent row deleted while this table was undeclared. This scans the stored rows (no body evaluation). CHECKs need no scan: they are row-local and deterministic, and the stamp's `definition` input changes when one is added. Record the scan as an accepted-tradeoff `NOTE:` (cost proportional to the table only when it declares a foreign key; revisit if that shows up in a profile — the fix would be adding foreign-key parents to host obligation 1);
- fire `materialized_view_added` (store catalogs and cached plans listen for it — `adoptMaterializedView` does not fire it because import does), then `warnKeyCoarsening` when `coarsenedKey` is set;
- stage nothing — the stored stamp is already the right one — and record no changes (no change-log entries, no cascade, no parent-side actions: no row changed).

Log the choice (`log('Adopted maintained table %s.%s (backing vouched; body not run)')`), as import does.

## Edge cases & interactions

- **Mismatched stamp, no stamp, host without the methods** → today's attach, unchanged. Covered by the existing suite (memory/store hosts implement neither).
- **`create table if not exists` over an existing catalog table** returns before any of this. Inspection.
- **Explicit `maintained (cols)` list**: the candidate derivation records `columns` exactly as the attach path would (`recordedColumns`), so the `definition` input agrees. Inspection, plus the round-trip test below uses the implicit form; the stamp unit test in the prereq covers stability.
- **MV-over-MV in one `apply schema`**: upstream B adopts (no writes) → downstream C sees B live and unwritten → C may adopt. Upstream B verifies with changes in the same transaction → B is in the change log → C verifies. B's changes committed in an earlier transaction → the module voided C's stamp at that commit (C was not live) → C verifies. Test the first two in one `it`.
- **Registration failure after adopt's attachDerivation** (eligibility gate): rolled back to a plain table, then dropped by `createMaintainedTable`'s catch, as today for attach. Inspection.
- **Replicating host** (`requiresReplicableDerivations`): `registerMaterializedView` runs the gate on adopt exactly as on attach. Inspection.
- **Constraint verification state across reopen**: today every constraint reads verified at open, so the plan the stamp was computed under and the plan at adopt agree. Once verification state survives a reopen (`constraint-trust-foreign-keys-of-databases-written-before-trust-state`, blocked), a foreign key read as unverified at open keeps a join the old plan eliminated; `sources`/`key` in the stamp then differ and adopt declines — the intended behaviour, no code here.
- **Transaction rolled back after an adopt**: nothing was written; the catalog change rolls back with the DDL as for any create. Inspection.

## Tests

Reuse the prereq's test host harness, extended to simulate a reopen: a test-held "disk" (rows and committed stamps per table); the wrapper module's `createBacking`/`create` seeds a table's rows from the disk when present (through the inner memory host, not the wrapper's `replaceContents`, which voids), and the wrapper's commit applies host obligation 1 using `db.isMaintenanceLive`. The test snapshots rows to the disk after the first Database commits, closes it, and declares the same schema on a second Database. Count body evaluations with a versioned application function in the body that increments a counter.

- Round trip: declare sources + maintained table, insert, commit, reopen → counter does not move, `select` returns the stored rows. Re-declare with the function's `version` bumped → counter moves, and the disk holds the new stamp after commit.
- Stale: a maintained table whose body's join was eliminated through a foreign key; `pragma foreign_keys = off`, insert an orphan child (the key becomes unverified, the table stale), commit → the disk's stamp is void; reopen → the body runs. (Find the existing constraint-trust staleness spec for the setup.)
- MV-over-MV in one transaction, as in the edge case above.

The "a module implementing neither method sees no change" acceptance is the existing suite passing (`yarn test`, and `yarn test:store` once before handoff since the store host is the other real host).

## Release

The acceptance of the originating request includes a published `@quereus/quereus` release carrying both tickets; that is the maintainer's normal release step, not part of this ticket. SiteCAD's lamina tickets (`lamina-backing-carries-a-derivation-stamp`, `entity-tags-persist-in-the-scenario-store`) implement the module side against whatever shape ships — mention the final method names and `isMaintenanceLive` in the review handoff so they can be relayed.

## TODO

- Factor `adoptMaterializedView`'s registration tail into a shared helper; build `adoptMaintainedDerivation` on it (cycle check, attach, link, register with rollback, conditional foreign-key scan, `materialized_view_added`, coarsening warning).
- In `createMaintainedTable`, evaluate gates 1–6 after `createTable` and choose adopt or attach; keep the existing failure cleanup around both.
- Add the change-log NOTE at gate 5 and the accepted-tradeoff NOTE at the foreign-key scan.
- Extend the prereq's test harness with the disk/reopen simulation and the commit-time voiding; add the three tests above.
- Docs: docs/mv-backing-host.md — a subsection "Adopt on create" under the derivation-stamp section, listing gates 1–6 beside the catalog-import gates and explaining why gates 4–5 replace an adopt ledger; docs/materialized-views.md § CREATE TABLE … MAINTAINED AS — a vouching host's stored rows are adopted without running the body.
- `yarn build`, `yarn test`, `yarn lint`, and one `yarn test:store` run.

## Notes from the prereq's review

- Gate 1 is `keepsDerivationStamps(host)` (`vtab/backing-host.ts`), the both-or-neither check the staging path already uses.
- `stageDerivationStamp(conn, stamp)` takes `string | undefined`: every full re-derivation stages, and `undefined` voids the stored stamp at commit. The harness (`test/util/stamp-keeping-module.ts`) models that.
- Not yet pinned: that `generateMaintainedTableDDL` of the adopt candidate (`{ ...table, derivation }`) equals the `definition` the attach path stamped from its `live` record. The round-trip test covers it; if it fails, compare the two stamps' `definition` fields first.
