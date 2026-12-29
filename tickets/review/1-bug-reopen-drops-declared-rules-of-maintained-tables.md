description: After closing and reopening a stored database, a table maintained from a query silently lost its CHECK, UNIQUE and foreign key rules and its indexes. They are now kept, and databases that earlier versions opened are repaired once.
architecture: docs/mv-constraints.md
files:
  - packages/quereus/src/schema/manager.ts                               # importMaterializedView, mustRefillInPlace, refillInPlace, tryAdoptPreExistingBacking, referencesRefilledTable, ImportCatalogOptions
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts       # adoptMaterializedView, restampFromBody, attachStaleDerivation, rebuildBacking, RowValidationOptions
  - packages/quereus/src/runtime/emit/materialized-view.ts               # refillLoadedTable, refreshMaintainedTable
  - packages/quereus/src/core/database.ts                                # inImplicitTransaction, _runInImplicitTransaction
  - packages/quereus/src/schema/table.ts                                 # declaresConstraintOrIndex
  - packages/quereus-store/src/common/store-module-schema-sync.ts        # rehydrateCatalog, reconcileLiveTables, repairMaintainedTables, validateUniqueOverStoredRows, recordRulesLoaded
  - packages/quereus-store/src/common/store-module-catalog.ts            # holdsNoObjects, recordsRulesLoaded, writeRulesLoaded
  - packages/quereus-store/src/common/store-module-index-build.ts        # validateUniqueOverExistingRows: caller-supplied error
  - packages/quereus-store/src/common/key-builder.ts                     # MV_RULES_LOADED_META_NAME
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - packages/quereus/bench/reference/store.json
  - docs/mv-backing-host.md
  - docs/mv-constraints.md
  - docs/view-persistence.md
  - docs/schema.md
  - docs/module-authoring.md
  - docs/invariants.md
difficulty: hard
repro: verified
severity: corruption
likelihood: normal-use
----
# Review: a maintained table keeps its declared rules and indexes when its database is reopened

A maintained table hosted in the store has two catalog entries: its table entry (`create table` with every constraint, plus its `create index` lines) and its view entry (the query). Reopening loaded the first and then discarded its rules and indexes when it loaded the second. Now the table entry is the authority for rules, indexes and column defaults, and the view entry supplies only the query, the module arguments and the tags.

## What changed

- **Adopt** (stored rows trusted, no recompute) registers the loaded record and replaces only what the query determines (`restampFromBody`).
- **Refill in place** (`refillLoadedTable`) is used when the loaded table declares a constraint or an index. It attaches the derivation marked stale and runs `refreshMaintainedTable` in its own implicit transaction. On failure the rows roll back and the table is registered as the plain table it was. A view without rules still drops and refills as before.
- **Live store tables** get their registered schema, indexes included, before the views are loaded as well as at the end (`reconcileLiveTables`).
- **`ImportCatalogOptions.validateUnique`** checks UNIQUE over every row after an in-place refill. The store implements it with the walk that `add constraint unique` uses.
- **One-time repair.** The catalog key `\0meta\0mv_rules_loaded` says that this database has been opened with the rules kept. Without it, every maintained table with a rule or index goes on the durable record of stale views, has all its index stores rebuilt, and is refilled and checked. The key is written at the end of the rehydrate, queued together with that record. A new database gets it before its first object.

## How to try it

Run the reproduction: create `mt (id integer primary key, v integer, constraint ck check (v > 0), constraint uq unique (v)) using store maintained as select id, v from src`, call `closeAll()`, reopen with `rehydrateCatalog`, then `insert into src values (3, -5)`. It must be refused by `ck`. For the repair, delete the meta key and plant a duplicate row directly in the stores before reopening, as the second test does.

## Tests added

All in `packages/quereus-store/test/mv-rehydrate-adopt.spec.ts`, under "the declared rules and indexes of a maintained table":

- `hold at each reopen that ends in an adopt` and `… a refill`, each bare and behind the isolation wrapper (4 tests): CHECK, UNIQUE and foreign key refuse a bad source row, and a lookup planned through the index finds the rows, over two successive reopens.
- `are repaired once in a database an earlier version opened`: the key is missing, a duplicate is stored, and the index store lacks its row. Two opens report the duplicate and leave the table readable as a plain table. After the source is corrected, the next open maintains the table and finds the row through the index.

They failed before the change, as the ticket's reproduction does.

## Checks run on the final source

- Store 2109 passing, isolation 491, engine 11527 passing and 23 pending, logic tests in store mode (`logic.spec.ts` 410 passing and 7 pending, `numeric-canonical.spec.ts` 22 passing). All other packages' suites and the script tests pass.
- eslint, every package's typecheck, and `docs:check` pass.
- The fork, context, repr and columns strict modes ran only over the materialized-view and maintained-table spec files, 429 passing in each. The full strict runs and the bundled app builds were not done.
- `bench:gate` failed on one counter, `catalog-rehydrate-54t` `iterateEntries` 68 → 69, which is the new catalog key. I accepted it with `bench:accept --allow-dirty`, so the recorded commit is the parent of this change.

Also tried in a scratch spec that was not kept: foreign key to a maintained parent plus a chain of views, after an adopt, a source left behind, and a crash, on atomic and non-atomic providers; a torn index store after a non-atomic crash; shape changes on a table with rules; `foreign_keys` off; a rehydrate inside an open transaction, both committed and rolled back; an index whose collation is not registered; and a crash after each of the 10 writes of the repair, all of which recover at the next open.

## Where this differs from the ticket

- `validateUnique` runs inside the refresh, after the CHECK and foreign key scan, not after the refresh returns. There its savepoint takes the rows back inside an explicit transaction, and it precedes the early commit a shape change makes.
- A view without rules is also refilled in place when another table's foreign key references it. Dropping it would be refused while rows point at it, and maintained children now keep their foreign keys.
- A table is not adopted when a maintained table its foreign key references was refilled in the same open.
- Index stores are rebuilt for every view on the stale record when the open starts, not only during the one-time repair. That covers a table the repairing open could not load, and a crash on a provider without atomic commits. A `NOTE:` in `repairMaintainedTables` gives the cost: views that were only stale at close are rebuilt too.
- A view whose own table entry did not load is not imported, and reports an error. A refill would have overwritten the entry that holds its rules.

## Known gaps

- Rules an affected version already removed from the table entry cannot be recovered. This is in the docs and in `.release-notes.pending.md`, which is git-ignored.
- With `foreign_keys` off at the open, unchecked keys are marked unverified for that session only, because the state is not stored. The next open reads them as verified. This is the existing limitation in `tickets/blocked/constraint-trust-foreign-keys-of-databases-written-before-trust-state.md`.
- By inspection only: if a parent view loses a key and its maintained child moves to a new key in the same refill, neither can go first, as with live refreshes.
- A database that opened without errors can now report one, for a broken rule or for a shape change that a refresh refuses. Hosts also see `materialized_view_refreshed` events during import from in-place refills.
- `importCatalog` can now take the execution mutex, so it must not be called from inside a statement. Its doc comment says so. For `bug-schema-change-lost-when-app-closes-without-closing-the-store`: do not run a refill from inside a queued catalog write, by inspection a deadlock risk.
- Maintained tables hosted in memory still lose their rules. That is `bug-reopen-drops-rules-of-maintained-tables-kept-in-memory`.
- `docs/invariants.md` is 2 words under its cap. See `tickets/blocked/invariant-register-outgrows-word-cap.md`.

## Worth a close look

- `restampFromBody`: whether every column attribute is taken from the right side.
- `refillLoadedTable`'s failure path when a shape change had already altered the stored table.
- `referencesRefilledTable`: a pending parent counts only when it has no stored table.
- `recordRulesLoaded`: the key must never be stored without the record of stale views.
