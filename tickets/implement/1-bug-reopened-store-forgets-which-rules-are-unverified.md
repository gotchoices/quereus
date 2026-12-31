description: After rows are saved with foreign-key checking switched off, queries are correct until the database is closed and opened again; from then on they can silently leave out the rows that have no parent. The store has to save which rules its rows are not known to satisfy.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus-store/src/common/constraint-verification-record.ts   # new: the record's format and the state it holds
  - packages/quereus-store/src/common/key-builder.ts                 # the \x00meta\x00 names
  - packages/quereus-store/src/common/store-module-catalog.ts        # readMetaEntry, writeStaleMvEntry (model for the write)
  - packages/quereus-store/src/common/store-module-schema-sync.ts    # onEngineSchemaChange, createCoordinator, ensureSchemaSubscription, rehydrateCatalog phase 3, markRulesUnverified
  - packages/quereus-store/src/common/store-module-base.ts           # runOnPersistQueue, whenSchemaPersisted
  - packages/quereus-store/src/common/store-module.ts                # create, connect, tearDownTableStorage, finishSession
  - packages/quereus-store/src/common/store-table-base.ts            # beforeDirectWrite :542
  - packages/quereus/src/schema/manager.ts                           # importTable :4248
  - packages/quereus/src/schema/constraint-verification.ts           # carryConstraintVerification
  - docs/module-capabilities.md, docs/store-catalog-persistence.md, docs/bundle.md
difficulty: hard
repro: verified
----
# The store saves which constraints are unverified

The engine marks a foreign key, a CHECK or a NOT NULL column *unverified* when the stored rows are not known to satisfy it, and then concludes nothing from it. The mark lives on the registered `TableSchema` only. The store saves a table as `create table` text, which has no place for it (and must not get one: that text is compared, hashed and sent to sync peers). So a reopened database trusts every constraint again.

This ticket saves the marks and restores them. Three follow-ups build on it and are not part of it: `store-saves-doubt-before-a-schema-change-writes`, `loaded-foreign-key-without-its-parent-is-unverified`, `detached-table-keeps-its-not-null-doubt`.

## Reproduction (run on 2026-12-31, `StoreModule` over an in-memory provider)

```sql
create table p (id integer primary key) using store;
create table c (id integer primary key, pid integer not null references p(id)) using store;
insert into p values (1);
insert into c values (1, 1);
pragma foreign_keys = false;
insert into c values (2, 99);
pragma foreign_keys = true;
select count(*) as n from c where not exists (select 1 from p where p.id = c.pid);   -- 1
-- new Database and StoreModule over the same provider, then rehydrateCatalog
-- the same query                                                                     -- 0, must be 1
```

## The record

One entry in the catalog store under the meta name `constraint_verification` (`buildMetaCatalogKey`), JSON:

```ts
interface VerificationEntry {
	/** Set when the store already held tables before it had this entry. See "The open question". */
	startedLate?: true;
	/** By qualified lowercased `schema.table`. A table that is not named has every constraint verified. */
	tables: Record<string, UnverifiedNames | 'all'>;
}
interface UnverifiedNames { notNull?: string[]; checks?: string[]; foreignKeys?: string[] }
```

`'all'` means every declared NOT NULL, CHECK and foreign key of that table. It is written only when the entry was found unreadable (below). Names are stored names, sorted, so that equal states give equal text. Put the types, the encoding and decoding, "the names unverified on this `TableSchema`" and "this `TableSchema` with these names marked" in the new file as plain functions and a small class; `store-module-schema-sync.ts` is 1,328 lines already (`wc -l`) and should only call it. A name the table does not have is ignored when marks are applied: `setConstraintVerification` throws for one, so do not go through it here.

## Loading it

`ensureVerificationRecordLoaded()` reads the entry once per subscription, as a `runOnPersistQueue` task, and is reset in `ensureSchemaSubscription`. It is separate from `seedStaleMvRecord`, because it must also run for a host that passes `loadAllDDL()` to `importCatalog` itself, and that path must not start consuming the clean-shutdown marker.

Awaited by: `create`, `connect` when it is given `importedTableSchema`, the start of `rehydrateCatalog`, and every write of the record.

- **Entry present and well-formed**: use it.
- **Entry present but not parseable or of the wrong shape**: nothing says which constraints hold. Warn, and put `'all'` for every table entry in the catalog. This is the posture `decodeStaleMvNames` takes for its entries.
- **Entry absent, catalog holds no table or view**: a new database. Write `{ tables: {} }` now, so that from here on absence means "written by an older version". Stop the catalog scan at the first table or view found.
- **Entry absent, catalog holds tables**: the open question. Start from no names, remember `startedLate: true`, and write nothing until there is a name to write.

### The open question

`tickets/blocked/constraint-trust-foreign-keys-of-databases-written-before-trust-state.md` asks what a database without the entry should assume. Today's behaviour stays: verified, no scan. Keep the decision in one function whose only caller is the last bullet above. `startedLate` is what lets a later release still recognise such a database after this version has written an entry into it; nothing reads it yet. Say so where it is declared.

## Applying it to a table

A module can already report state when a table is created: the engine registers the `create` result as returned. Loading has no such path, because `SchemaManager.importTable` discards what `connect` returns. Close that gap in the engine instead of patching tables afterwards from the store:

- `importTable` registers `carryConstraintVerification(connected.tableSchema, tableSchema)` when the connected instance has a `tableSchema`. The parsed declaration is still what is registered; only doubt is added. No event, and no moment at which the table is registered without its marks.
- `StoreModule.connect`, given `importedTableSchema`, builds the `StoreTable` from that schema with the recorded names marked. An instance that is already connected is returned as before and carries the live marks, so a second `rehydrateCatalog` keeps them.
- `StoreModule.create` marks the recorded names on the schema it builds the `StoreTable` from. A session that declares its tables again instead of loading the catalog opens the stored rows this way (see the comment in `create`). If the catalog has no entry for the table, the name is left over from a drop that was cut short: forget it instead.

The isolation wrapper needs no change: `IsolatedTable.tableSchema` is the wrapped table's.

## Keeping it current

From `onEngineSchemaChange`, for the table the event names, and only if `ownsTableCatalogEntry` says it is ours:

- `table_added`, `table_modified`, and the materialized-view events: take the names from the record registered now. For `table_modified` whose `oldObject` has another name (a rename), also forget the old name, unless the two differ only in case.
- `schema_removed` is a detach: keep the names of its tables.
- A table that is not registered (its import failed, its schema is detached) keeps what the record says about it.
- A dropped table is forgotten in `tearDownTableStorage`, after `removeTableDDL`. That covers `destroy` and `reclaimDetachedTable`. Doing it earlier would, after a crash, leave the table in the catalog without its marks.
- At `rehydrateCatalog`, forget names that have no table entry in the catalog.

**Order.** Doubt an event adds is queued before that event's own catalog writes; doubt it removes is queued after them. Each write takes its text when it is queued and is skipped when equal to the last one queued, as `persistStaleMvSetIfChanged` does, with `{ sync: true }`. An unrelated schema change therefore costs no write, and neither does a second unchecked insert, since the engine announces nothing when the key is already unverified.

## Never a row before its mark

The engine marks before the first unchecked row reaches the module, and the event is synchronous, but the write is only queued. So add `whenVerificationSaved()`: returns at once when the last text queued is the last text stored; otherwise waits for the queue, and if the write failed, tries once more and rejects. Await it:

- in the coordinator's `beforeWrite` callback (`createCoordinator`), so a commit that cannot save the record fails and stores no row;
- in `StoreTableBase.beforeDirectWrite`, which every write outside the coordinator already awaits (`update` with no transaction, `applyExternalRowChanges`, `replaceContents`);
- at the start of `tearDownTableStorage`, because a dropped parent's keys are marked before the module is called;
- in `whenSchemaPersisted`, so the statement that made the change reports the failure, and in `finishSession`.

Queue the write with `runOnPersistQueue` and log its rejection, not with `enqueuePersist`: that would report a failure at the end of a statement whose commit had already repeated the write successfully.

This order is what makes the entry correct on a provider without `beginAtomicBatch` too. The mark is not transactional, in memory or on disk: after a rollback the key stays unverified in both.

## Materialized views at a load

A store-hosted view's table is loaded as a plain table first and carries its marks. If the view is then *adopted* (`adoptedBackings` has its name), they stand. If it is recomputed in place, the refill has scanned every stored row against every CHECK that applies to an insert or update and, while `foreign_keys` is on, every foreign key (`rebuildBacking`). So after such an import succeeds, call `setConstraintVerification(…, true)` for exactly those that are still marked. Without this, `markRulesUnverified`, which marks every rule of a view whose import failed and was meant to last one session, would now be saved and stay for good after the cause is fixed. Correct its comment ("for this session").

## Edge cases & interactions

- **Rollback**: `begin`, unchecked insert, `rollback`, reopen. The key reads unverified. By inspection.
- **Stop without a clean close**: the reproduction does not call `closeAll`. Test.
- **Isolation wrapper**: rows are staged and flushed at commit through the same coordinator. Test the reproduction bare and wrapped.
- **The record cannot be written**: the commit rejects, the row is not stored, and a later commit succeeds once the store accepts writes. Test with a catalog store that refuses this key once or permanently.
- **Rename of a table, column or constraint; drop of a constraint or column; drop then create under the same name**: all follow from "take the names from the registered record". By inspection; one test for a table rename, which is the only one that moves an entry.
- **A stop inside an ALTER or a rename**, between the module's catalog write and the engine's mark, still loses the mark. That is `store-saves-doubt-before-a-schema-change-writes`.
- **A name in the record that no longer exists**: ignored when applied, dropped at the table's next event.
- **An older version opens the store**: it classifies the key as `meta` and ignores it, so its unchecked writes are not recorded and its renames leave old names. Put a `NOTE:` beside the existing one about going back a version in `seedAndLoadCatalog`.
- **Two events before the queue drains**: each write carries its own text, so the last one wins and a clearing cannot overtake the catalog write it belongs to.
- **A `persistQueue` task must never await `whenVerificationSaved`**: it would wait for itself.
- **Read-only use, or a module nobody uses**: `registerModule` must still not open the catalog store.
- **Catalog tests that compare all entries or count writes** will see one more meta entry in a new store.

## Tests

In a new `packages/quereus-store/test/constraint-verification-persistence.spec.ts`: the reproduction reopened without closing, bare and wrapped (expect 1, and `foreign_key_info('c').verified` = 0); the same after `alter table c rename to c2`; the refused record write; a malformed entry (every rule reads unverified, the load reports no error); and a view with a CHECK whose import fails in one session and succeeds in the next (its CHECK reads verified again). In the engine, one case for `importTable` taking doubt from the connected instance, beside the existing `constraint-verification.spec.ts` cases.

## TODO

- Engine: `importTable` carries doubt from the connected instance; update its doc comment and `ImportCatalogOptions` docs if they contradict it
- Store: the record file, the meta name, loading, applying in `connect` and `create`
- Store: upkeep from events, `tearDownTableStorage`, `rehydrateCatalog`; the ordering rule
- Store: `whenVerificationSaved` at the five places above
- Store: clear marks after a refill in phase 3
- Tests as listed
- Docs: `module-capabilities.md` § Constraint verification state (*Reporting it*: a module may also report on the table its `connect` returns during an import; *What is not persisted*: the store now saves it); a section in `docs/store-catalog-persistence.md` for the entry, its order of writes and `startedLate`; `docs/bundle.md` § Verification says the state is not persisted
- Run the store, isolation and engine suites, lint and typecheck; `yarn test:store` needs the store package built first
