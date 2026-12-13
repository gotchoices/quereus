description: After a host removes a schema, the in-memory storage backend still holds that schema's tables, so re-adding a schema under the same name and re-creating one of its tables fails with "already exists", and the removed tables' rows stay in memory for the rest of the process.
architecture: docs/schema.md
files:
  - packages/quereus/src/schema/manager.ts            # removeSchema (~l.787-824): empties the catalog and announces `schema_removed`; makes no module-facing call for the tables it removes
  - packages/quereus/src/vtab/memory/module.ts        # `tables`, a Map keyed by lowercased `schema.table` that only `destroy` (the DROP TABLE path) removes from
  - packages/quereus/test/schema/remove-schema-listener-state.spec.ts  # its second test registers a second module instance purely to work around this
repro: verified
severity: edge-case
likelihood: unusual
tradeoffs: Releasing a removed schema's module tables discards rows a host may expect a detach to preserve — the persistent store backend deliberately keeps its catalog across one — so the fix has to settle what a detach means for stored data before it can touch either backend, and a host that never re-attaches a schema is unaffected either way.
----

# Removing a schema does not release the tables its backend holds

## What is wrong

Removing a schema (`SchemaManager.removeSchema`, the host-side detach — Quereus has no SQL `DETACH` verb) clears the schema from the catalog and tells every engine-side listener to forget it. It does not tell the storage module anything about the tables that just left. The in-memory backend keys its live tables by the lowercased `schema.table` string and only forgets one when `DROP TABLE` reaches its `destroy`, so after a detach it still holds every table of the departed schema.

Two consequences:

- **Re-creating the table fails.** Adding a schema back under the same name and issuing the same `create table` is refused, because the backend still has the old one.
- **The rows are unreachable and unreclaimable.** Nothing in the catalog names those tables any more, so no statement can read, write or drop them, and their memory is held for the life of the process.

## Reproduction (verified, 2026-12-13, on `main` at `ticket(implement): bug-a-removed-schema-keeps-its-tables-auto-analyze-armed`)

```ts
const db = new Database();
db.schemaManager.addSchema('s');
await db.exec('create table s.t (id integer primary key, v integer) using memory');
await db.exec('insert into s.t values (1, 10)');
db.schemaManager.removeSchema('s');
db.schemaManager.addSchema('s');
await db.exec('create table s.t (id integer primary key, v integer) using memory');
// throws: Module 'memory' create failed for table 't': Memory table 't' already exists in schema 's'.
```

Dropping the table before removing the schema avoids both consequences, which is the workaround available today.

## Expected behaviour

Removing a schema and adding one back under the same name leaves a host where it started: the same `create table` succeeds, and the detached tables' memory is reclaimable. What the detached rows should be — released, or retained and reachable again on re-attach — is the decision this ticket needs; the persistent store backend's catalog deliberately survives a detach (`StoreModuleSchemaSync.dispatchSchemaChange` ignores `schema_removed` for exactly that reason), so whichever answer is chosen has to read sensibly for both backends.

## Where the decision lands

The engine now announces `schema_removed` to every schema-change listener, so a backend *can* observe a detach; the memory module's listener (`MemoryTableModule.onCatalogChange`) currently ignores it. The alternative is for `removeSchema` to make a module-facing call per departing table, the way `DROP TABLE` reaches `destroy` — which keeps the rule "the engine tells a module about its own tables through module-facing calls, not through events" intact but means the detach decides the data's fate for every backend at once.
