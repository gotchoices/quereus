---
description: When an application replaces a storage module by registering a new one under the same name, existing tables stay partly tied to the old one. Writes then fail, or report success without being saved, and materialized views can go wrong. After a replacement, everything should use the new module.
architecture: docs/schema.md, docs/mv-backing-host.md#cross-module-atomicity
files:
  - packages/quereus/src/core/database.ts  # Database.registerModule (~1543), hookModuleEvents, removeConnectionsForTable
  - packages/quereus/src/schema/manager.ts  # SchemaManager.registerModule (~529); the four `new Schema(...)` sites (~473, 836, 858)
  - packages/quereus/src/schema/schema.ts  # Schema constructor, Schema.addTable
  - packages/quereus/src/schema/change-events.ts  # ModuleAddedEvent: declared and documented, never sent
  - packages/quereus/src/core/statement.ts  # compile(): the listener already maps module_* to 'vtab_module' (~427)
  - packages/quereus/src/core/database-materialized-views.ts  # subscribeToSchemaChanges, registerMaterializedView
  - packages/quereus/src/core/database-assertions.ts  # subscribeToSchemaChanges: schemaGeneration
  - packages/quereus/src/core/database-transaction.ts  # commitTransaction, rollbackOpenConnections, resetToAutocommit
  - packages/quereus/src/core/database-events.ts  # hookModuleEmitter (~711), unhookModuleEmitter
  - packages/quereus-isolation/src/isolated-table.ts  # buildConnection (~373): adopts a registered covering connection by table name (read only)
  - packages/quereus-store/src/testing/memory-provider.ts  # provider for the regression spec
  - docs/schema.md
  - docs/invariants.md
  - docs/module-authoring-transactions.md
  - docs/usage.md
difficulty: hard
repro: verified
---

`registerModule(name, module)` over a name in use is supported, and hosts use it to go on after losing the connection to a store: same tables, same data, new module instance. Refusing the replacement is not an option.

## What was observed

Run against a `StoreModule` over a shared in-memory provider whose handles can be closed, both bare and wrapped by `createIsolatedStoreModule`. "Fresh reader" means a second `Database` that rehydrates the catalog from the same provider.

| Situation after the replacement | Result |
|---|---|
| Isolation wrapper, old store closed, no views, plain `insert` | **Reports success, and the same `Database` reads the row back, but a fresh reader does not see it: the row was never stored** |
| Any materialized view over the table, old store closed, `insert` | Throws from the closed instance |
| Bare store, old store left open, `group by` view with `min()`, then `delete` | **No error, wrong view.** The view keeps the deleted row's minimum and count, because its recompute read the source through the old instance, which cannot see the pending delete |
| `alter table … add column`, `create index`, old store closed | Throws from the closed instance |
| A `select` prepared before the replacement, old store closed | Throws from the closed instance |
| Transaction that wrote a row, then the replacement, then another write, then `commit`; old store left open | Both rows stored, but inside the transaction the first row is no longer visible |
| The same with the old store closed | `commit` throws, and in these runs nothing was stored |

The half-stored write the original report describes (source row kept, view row missing) was not observed: in these runs the old store threw while the statement was still running, before any commit. It follows from `commitOrder` when the old instance only fails at commit, and the fix below removes the cause either way.

## Causes

Five places keep the old instance.

1. **Table records.** `TableSchema.vtabModule` holds the instance the table was created with, and `requireVtabModule` answers it. Scans and ordinary writes look the module up by name instead.
2. **Compiled plans.** Replacing a module sends no event. `module_added` is declared in `change-events.ts` and documented in `docs/schema.md`, and `Statement` already listens for `module_*`, but nothing sends it. Prepared statements, view maintenance plans, derived-row validators and assertion plans therefore keep what they captured.
3. **Registered connections.** The old instance's connections stay in `Database.activeConnections` under the table's name. The isolation wrapper's `buildConnection` adopts whichever covering connection it finds there, so the new wrapper's table attaches to the old wrapper's connection. At commit the old wrapper flushes its own, empty staging area, and the new wrapper's staged rows are never flushed. This is the unsaved insert.
4. **An open transaction.** Work done before the replacement sits on the old instance and work after it on the new one, and the two cannot commit together.
5. **Module event emitters.** `hookModuleEmitter` returns early when the name is already hooked, so a new instance with its own emitter is never listened to. (By reading; not run.)

## Design

A throwaway prototype of everything below fixed every row of the table, bare and isolated. The full engine (11846), store (2223), isolation (512) and sync (902) suites passed with it. It has been reverted.

**One rule for a table's module.** A table record in the catalog always carries the instance registered under its `vtabModuleName`. Enforce it in `Schema.addTable`, which every registration passes through and which is already allowed to return a corrected record. Give `Schema` a lookup function from `SchemaManager` (all four `new Schema` sites). When the registered instance or its aux data differs from the record's, `addTable` stores a copy carrying the registered ones. A name that is not registered leaves the record alone. Enforcing it there also covers a module whose `alterTable` answers with a record that still names the old instance, which patching records once inside `registerModule` would not.

`SchemaManager.registerModule` then passes each table recorded under the name (compared case-insensitively) through `addTable` again. Do not change records in place: caches are keyed by record identity. A maintained table's `derivation` object must stay the same object, which a shallow copy does.

**Send `module_added`.** Send it from `Database.registerModule` after `onRegister`, so the new instance is ready to be asked for plans. Send it even when `onRegister` throws, since the module is registered by then. `objectName` is the lowercased name. Add a field saying whether an instance was replaced, so that a first registration does not recompile every view. Do not send `table_modified` per table instead: no definition changed, and store modules, watches and dependent views all react to that event.

- `Statement`: the recorded `vtab_module` dependency has the spelling in the table record, so compare it case-insensitively. Other dependency types keep their exact comparison (the naming contract in `docs/schema.md`).
- Materialized views: on a replacement, call `registerMaterializedView` again for every view that has a live maintenance plan. That also rebuilds its validator. If it throws, log it and call `markMaterializedViewStale`. Iterate over a copy of the keys and skip a key that has lost its plan meanwhile, because marking one view stale cascades to its readers. Views already stale or behind have no plan and stay as they are.
- Assertions: a replacement bumps `schemaGeneration`.

**Drop the old connections.** When a different instance is registered, take the connections of the affected tables out of the registry before anything can look them up. Re-registering the same instance must not do this. The prototype matched the qualified `schema.table`. A third-party module may register under the bare table name (the example in `docs/module-authoring-transactions.md` does), so match that too, unless a table of another module has the same bare name.

**An open transaction.** `registerModule` is synchronous and cannot roll back. Hand the removed connections that are open to `TransactionManager`, which keeps them aside and rolls them back with the rest when the transaction ends. If the transaction has changed rows of an affected table (`getChangedRowCounts()`), it cannot be committed: `commitTransaction` throws before the first connection commits, everything rolls back, and the error names the module and says why. A transaction that only read those tables, or wrote only other modules' tables, commits normally; the connections kept aside must still be ended then, so that TXN-001 (one commit or rollback per begin) holds. The prototype only cleared its list on that path, so this part is new work.

**Event emitters.** Keep the emitter with its subscription in `moduleSubscriptions`. The same emitter again is a no-op (hosts share one emitter across instances, and it must not be subscribed twice). A different one replaces the old. A new instance without an emitter unhooks the old.

**Not changed.** `Table` handles from `db.getTable` stay snapshots, as documented. A host that evicts the catalog and applies the schema again after registering keeps working.

## Tests

One spec in `packages/quereus-store/test`, run for the bare and the isolated store. Build the provider as a closable handle over a shared `createInMemoryProvider()`: a proxy whose `closeAll` makes that handle and the stores it gave out throw, while the shared bytes stay. That package's tests load the engine from `packages/quereus/dist`, so build the engine first.

- Close, replace, insert, delete: a projection view and a `group by` view with `min()` follow both, and a **fresh reader** sees the row. Reading through the same `Database` does not catch the unsaved insert.
- A prepared `select`, `alter table … add column` and `create index` work after the replacement.
- Replace inside a transaction that wrote the table: `commit` throws, nothing is stored, and the next transaction works. After a transaction that only read it, `commit` succeeds.

Add one engine-level test that a replaced module's new emitter is heard and a shared one is heard once.

## TODO

- Write the store spec first and see it fail
- `Schema.addTable`: carry the registered module and aux data; restamp tables in `SchemaManager.registerModule`
- Send `module_added` with the replaced flag; handle it in `Statement`, the materialized view manager and the assertion evaluator
- Remove the old instance's connections; keep open ones aside and end them with the transaction; refuse the commit when affected rows were written
- Re-hook event emitters
- `docs/schema.md`: the `registerModule` row and the `module_added` row; check the `defineTable` example, which pairs a custom `vtabModule` with the name `'memory'` and so would now get the registered memory module
- `docs/usage.md` and `docs/module-authoring-transactions.md`: what a replacement does to connections and to an open transaction
- `docs/invariants.md`: an SCH entry for "a registered table's module is the one registered under its name"
- Run the engine, store, isolation and sync suites, `yarn lint` and `yarn typecheck`
