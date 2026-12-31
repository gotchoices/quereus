description: A stored database now remembers, across closing and reopening, which of its rules its rows are not known to satisfy. Before, it trusted every rule again and queries could silently leave out rows that had no parent.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus-store/src/common/constraint-verification-record.ts   # new: the entry's format, the state, load / add / set / whenSaved
  - packages/quereus-store/src/common/store-module-catalog.ts        # verification, whenVerificationSaved, whenSchemaPersisted, removeTableDDL, withRecordedDoubt
  - packages/quereus-store/src/common/store-module-schema-sync.ts    # onEngineSchemaChange, announcedStoreTable, createCoordinator, rehydrateCatalog, markRefilledRulesVerified, forgetTablesWithoutEntry
  - packages/quereus-store/src/common/store-module.ts                # create, connect, tearDownTableStorage, finishSession
  - packages/quereus-store/src/common/store-table-base.ts            # beforeDirectWrite
  - packages/quereus-store/src/common/key-builder.ts                 # CONSTRAINT_VERIFICATION_META_NAME
  - packages/quereus/src/schema/manager.ts                           # importTable
  - packages/quereus/src/schema/table.ts                             # checkJudgesDerivedRows (new export)
  - packages/quereus-store/test/constraint-verification-persistence.spec.ts   # new
  - packages/quereus/test/constraint-verification.spec.ts
  - packages/quereus/bench/reference/store.json
  - docs/store-catalog-persistence.md, docs/module-capabilities.md, docs/bundle.md, docs/mv-backing-host.md
difficulty: hard
----
# The store saves which constraints are unverified

The engine marks a foreign key, CHECK or NOT NULL *unverified* when the stored rows are not known to satisfy it. The store now saves those marks in one catalog entry, `\x00meta\x00constraint_verification`, and restores them when tables are loaded or declared again. The design is in `docs/store-catalog-persistence.md` § Unverified constraints.

## What to check it with

```sql
create table p (id integer primary key) using store;
create table c (id integer primary key, pid integer not null references p(id)) using store;
insert into p values (1);
insert into c values (1, 1);
pragma foreign_keys = false;
insert into c values (2, 99);
pragma foreign_keys = true;
-- a new Database and StoreModule over the same provider, then rehydrateCatalog
select count(*) as n from c where not exists (select 1 from p where p.id = c.pid);   -- 1 (was 0)
select verified from foreign_key_info('c');                                          -- 0
```

## How it works

- **Loading**: `ensureLoaded` reads the entry once per subscription, on the persist queue. `create`, `connect` with an imported schema, `rehydrateCatalog` and every wait for a save await it.
- **Applying**: `connect` and `create` mark the schema they open the table with. `SchemaManager.importTable` now adds the doubt on the connected instance's `tableSchema` to the parsed declaration it registers.
- **Upkeep**: `onEngineSchemaChange` queues added doubt before the event's own catalog writes and removed doubt after them.
- **Never a row before its mark**: `whenVerificationSaved` is awaited by the coordinator's commit, `beforeDirectWrite`, `tearDownTableStorage` and `finishSession`. `whenSchemaPersisted` awaits the same save without loading the record.
- **After a refill in phase 3**: the CHECKs and foreign keys that the refill scanned are marked verified again.

## Where it differs from the implement ticket

- **A renamed table's old name is forgotten when its catalog entry is removed** (`finalizeRename` → `removeTableDDL`), not at `table_modified`. On a provider that copies stores and leaves the old ones behind, a stop between the two would otherwise leave the old table in the catalog without its marks.
- **A commit with no pending writes does not wait for the save**, so an empty transaction does not fail because the record cannot be written.
- **The engine has a new exported predicate, `checkJudgesDerivedRows`.** The store has to know which CHECKs a refill judges. Three places in the engine wrote the same test inline and now use it.
- **Marks are not cleared after a refill inside an open transaction**, because a rollback would bring the earlier rows back.
- `store-module-schema-sync.ts` grew from 1,328 to 1,401 lines (`wc -l`), although the format and state are in the new file.

## Tests added

| Test | What it verifies |
| --- | --- |
| store: an orphan stored with foreign_keys off is still found (bare, and behind the isolation wrapper) | the reproduction, without a clean close |
| store: the doubt follows a renamed table | the entry moves to the new name |
| store: a commit stores no unchecked row while the record cannot be saved | the commit rejects, the row is not stored, a later commit works |
| store: a commit makes up for one failed write of the record | the single retry |
| store: an unreadable record leaves every constraint unverified, and the tables load | the `'all'` posture |
| store: the CHECK of a view that could not be imported is trusted again once the view is refilled | marks from a failed import do not stay for good |
| engine: takes over, for a table imported from its DDL, the doubt of the table its module returns | `importTable` |

## Validation

All pass: the store (2,233), isolation, LevelDB, IndexedDB, React Native LevelDB, NativeScript, sync, sync-client, sync-coordinator, bundle and quoomb-web suites; the engine suite; the engine's logic tests in store mode; lint, typecheck and `docs:check`. The suites were run in shards. After the engine and store-mode runs only comments and docs changed in `src`.

`bench:gate` failed on `store/catalog-rehydrate-54t` alone, by the two reads this adds per rehydrate (`singleGets` 2 → 3, `iterateEntries` 69 → 70). The reference was accepted again from the uncommitted tree; its ratio guards passed.

A throwaway script over the real LevelDB provider also gave the intended result, with no test kept, for: rollback, renamed column and constraint, dropped constraint, table dropped and created again, parent dropped with `foreign_keys` off, and a store without the entry (`startedLate` is written with the first name).

## Known gaps

- **Not run**: `test:fork-strict`, `test:context-strict`, `test:repr-strict`, `test:columns-strict`.
- **By inspection only**: a refused save on the direct-write path and in `closeAll` (it rejects and leaves no clean-shutdown marker); an adopted view that carries marks; a detached schema keeping its names; a host that passes `loadAllDDL()` to `importCatalog` itself. No test stops between two individual writes, so the order of queued writes is argued, not tested.
- **A full disk inside an explicit transaction**: from the code, the statement that sets the mark reports the failure through `whenSchemaPersisted` although its row stays pending, and the commit tries again. Worth a look.
- **NOT NULL marks on a view's table are not cleared by a refill.** The implement ticket claims only CHECKs and foreign keys for it. Such marks come from an unreadable entry, and then last until something calls `setConstraintVerification`.
- **After an unreadable entry every constraint of an ordinary table stays unverified** for the same reason. That is safe and costs optimizations (`tickets/blocked/constraint-trust-how-a-constraint-is-verified-again.md`).
- **A stop inside an ALTER or a rename**, between the module's catalog write and the engine's mark, still loses the mark: `store-saves-doubt-before-a-schema-change-writes`.
- **A store written before this entry existed is still trusted.** `doubtOfStoreWithoutEntry` is the one place to change once the blocked question is answered.
- **Going back to an earlier version**: its unchecked writes are not recorded. There is a `NOTE:` in `seedAndLoadCatalog`.
