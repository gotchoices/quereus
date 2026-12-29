description: After closing and reopening a stored database, a table maintained from a query silently lost its CHECK, UNIQUE and foreign key rules and its indexes. They are now kept, and databases that earlier versions opened are repaired once.
architecture: docs/mv-constraints.md
files:
  - packages/quereus/src/schema/manager.ts                               # importMaterializedView, mustRefillInPlace, refillInPlace, tryAdoptPreExistingBacking, referencesRefilledTable, ImportCatalogOptions
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts       # adoptMaterializedView, restampFromBody, attachStaleDerivation, rebuildBacking, RowValidationOptions
  - packages/quereus/src/runtime/emit/materialized-view.ts               # refillLoadedTable, refreshMaintainedTable
  - packages/quereus/src/core/database.ts                                # inImplicitTransaction, _runInImplicitTransaction
  - packages/quereus/src/schema/table.ts                                 # declaresConstraintOrIndex
  - packages/quereus-store/src/common/store-module-schema-sync.ts        # rehydrateCatalog, reconcileLiveTables, repairMaintainedTables, validateUniqueOverStoredRows, recordRulesLoaded, markRulesUnverified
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
# A maintained table keeps its declared rules and indexes when its database is reopened

A maintained table hosted in the store has two catalog entries: its table entry (`create table` with every constraint, plus its `create index` lines) and its view entry (the query). A reopen used to load the first and then discard its rules and indexes when it loaded the second. The table entry is now the authority for rules, indexes and column defaults; the view entry supplies the query, the module arguments and the tags.

- A table whose stored rows are trusted is **adopted** with the loaded record, with only what the query determines taken from the query.
- Otherwise, a table that declares a rule or an index, or that a foreign key references, is **refilled in place** by the code behind `refresh materialized view`, and its CHECK, UNIQUE and foreign key rules are checked over every row. Other tables are dropped and refilled as before.
- A database that earlier versions opened is **repaired once**: index stores are rebuilt and every table with rules is refilled and checked. The catalog key `mv_rules_loaded` records that this was done.
- If a refill fails, the old rows stay readable as a plain table, the error is in `RehydrationResult.errors`, and the next open tries again.

The design is in `docs/mv-backing-host.md` (§ Refilling a stored table), `docs/mv-constraints.md` and `docs/view-persistence.md`.

## Known limits

- Rules that an affected version already removed from the table entry cannot be recovered.
- With `foreign_keys` off at the open, unchecked keys are marked unverified for that session only; see `constraint-trust-foreign-keys-of-databases-written-before-trust-state` (blocked).
- `importCatalog` can take the execution mutex, so it must not be called from inside a statement.
- Maintained tables hosted in memory still lose their rules: `bug-reopen-drops-rules-of-maintained-tables-kept-in-memory`.

## Review findings

**Checked:** the implement diff before its summary, then the adopt, refill, reshape and repair code around it, the order of the durable writes, every caller of `importCatalog` and `rehydrateCatalog`, and the docs the change touches. A temporary spec, since removed, ran with and without the isolation wrapper, on atomic and non-atomic providers, over adopts and refills. It covered three successive reopens of a table with column defaults, column and table tags, a collated UNIQUE, a partial unique index, and constraints and indexes added and dropped between opens; a `select *` view whose source gained a column; cascading foreign keys between maintained and plain tables; and failed refills.

The four places the implementer asked about:

- `restampFromBody`: column attributes, tags, defaults and generated DDL were the same before and after each reopen.
- `refillLoadedTable`'s failure path: it reverts the registered record, so the catalog matches a table a reshape already altered. By reading only.
- `referencesRefilledTable`: a pending parent with a stored table checks its children when it is refilled in place. A parent that lost a row removed the child rows by cascade.
- `recordRulesLoaded`: the key is written in the same queued task as the list of stale views, after it, so a failed list write stops the key too. By reading only.

**Found and fixed here**

- **After a failed import, queries hid the rows the error was about.** The table was kept as a plain one with its CHECK and foreign keys still taken as proven, so `select … where not (v > 0)` returned nothing although the import had just reported such a row. `rehydrateCatalog` now marks the CHECKs and foreign keys of every table whose view did not import as unverified for the session (`markRulesUnverified`). One test covers both kinds; before the fix both queries returned no rows. `docs/mv-backing-host.md` says so.

**Major, new tickets:** none. The one defect found had a small fix.

**Overlap with another ticket:** `bug-a-maintained-tables-rules-are-gone-after-a-reopen` (implement) reports the same defect and was written before this work, with a different design. A note at its top says what is already fixed, so nobody builds it twice.

**Tripwire:** UNIQUE has no unverified state, so over a table kept with a duplicate `select distinct` can return a value twice (`group by … having count(*) > 1` finds it). `NOTE:` at `markRulesUnverified`, and a sentence in `docs/mv-backing-host.md`.

**Tests:** the implementer's five were kept. Each covers a separate reopen path, and none restates the code.

**Source size:** `store-module-schema-sync.ts` is now 1165 lines (`wc -l`). Not split: the repair and refill methods share the stale-view record with the rest of the file.

**Run on the final source:** lint, `docs:check`, the store package's typecheck, and `yarn test` for every workspace all pass (store 2110, engine 11527 with 23 pending, isolation 491). Not run again: the store-mode logic tests, `bench:gate` and the strict modes. This pass changed only what happens when a view fails to import.
