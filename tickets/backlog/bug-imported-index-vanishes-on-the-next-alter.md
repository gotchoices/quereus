description: When a saved database is reloaded onto an in-memory table that already exists, any index that comes back with it is only half restored — the engine knows about it but the table's storage does not. The next time anyone changes that table's columns or constraints, the index disappears from the catalog without a word, so queries that relied on it quietly go back to scanning.
architecture: docs/module-authoring-schema-changes.md
files:
  - packages/quereus/src/schema/manager.ts                         # importIndex (around l.3953) registers the index without calling the module's createIndex
  - packages/quereus/src/vtab/memory/layer/manager.ts              # adoptRegisteredSchema declines the record as structurally incongruent
  - packages/quereus/src/vtab/memory/module.ts                     # alterTable returns manager.tableSchema, which never held the imported index
  - packages/quereus/test/index-ddl-roundtrip.spec.ts              # l.210-240 is the existing import-onto-an-existing-memory-table path
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: The only in-tree caller that imports onto an already-created memory table is a round-trip test, and the real persistence path (the store module) creates the table and the index together — so a maintainer might judge this a shape no application reaches and close it as not worth the import-path rework.
----

# An index restored by catalog import onto an existing memory table is dropped by the next ALTER

`SchemaManager.importIndex` adds the index to the registered `TableSchema` without calling the owning module's `createIndex`. For a memory table that means the engine's catalog and the module's own copy of the table disagree *structurally* from that moment on: the catalog lists the index, the `MemoryTableManager` does not, and no storage structure exists for it.

Every `alterTable` arm builds its answer by spreading the manager's copy, and the engine registers that answer verbatim — so the next structural ALTER on the table silently removes the imported index from the catalog.

## Reproduction (verified)

```
create table t (id integer primary key, email text null, name text null);
insert into t values (1, 'a', 'x');
-- then, programmatically:
--   await db.schemaManager.importCatalog(['create index ix_email on t(email)']);
```

`select index_name from index_info('t')` reports `ix_email`. After `alter table t add column z integer null` it reports nothing. No error, no warning, and the query that the index was imported for goes back to a scan.

This predates `bug-alter-table-reverts-tags-written-after-create`, which made the memory module refresh its copy of a table from `table_modified`. That refresh does not reach the import at all — `importIndex` announces nothing — and it deliberately *declines* a record whose layer-visible shape (columns, key, index list, UNIQUE constraints) differs from the module's own, because adopting one would swap a table out from under the storage layers that already built structures for it. So the divergence survives untouched: a later tag edit on the table is declined with `Declining the catalog's record … (index ix_email added)` at warning level, and the next structural ALTER removes the index as before.

## Expected behaviour

An index the catalog holds for a module-backed table is one the module knows about. Either the import path builds it in the module (the same work `CREATE INDEX` does, which is what makes the index actually usable rather than merely listed), or the import refuses an index on a table whose module cannot be asked to build it — but not a catalog entry backed by nothing, which a later statement then deletes in silence.

Worth deciding alongside that: whether `index_info` should list an index no storage structure backs at all. Today it does, so between the import and the ALTER the catalog advertises an index the planner may choose and the table cannot serve from a structure.

## Use cases

- A tool that saves a database's DDL and restores it statement by statement onto a live `Database` whose tables already exist.
- The existing round-trip coverage in `packages/quereus/test/index-ddl-roundtrip.spec.ts` (`importCatalog reconstruction`), which establishes the table first so the memory module can connect, then imports the index bundle. It asserts the catalog right after the import and never runs an ALTER afterwards, which is why the loss has gone unnoticed.
