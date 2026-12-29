description: If a rule or index added to a saved, automatically maintained table contains a broken character that storage cannot write, the statement succeeds but the change is not saved. Nor is any later change to that table's definition, so all of them are gone after the database is reopened.
architecture: docs/view-persistence.md
files:
  - packages/quereus/src/schema/catalog-persistability.ts          # assertCatalogObjectPersistable, the check to run before registering
  - packages/quereus/src/runtime/emit/add-constraint.ts            # runAddConstraint does not run it
  - packages/quereus/src/schema/manager.ts                         # createIndex and commitCatalogOnlyTableSwap do not run it; updateMaterializedViewTags does
  - packages/quereus-store/src/common/store-module-catalog.ts      # maintainedViewCatalogEntry, updateMaterializedViewDDL
difficulty: easy
repro: verified
severity: corruption
likelihood: contrived
tradeoffs: It takes text with an unpaired surrogate (half of a two-part UTF-16 character) in a constraint or an index, which hardly occurs outside a test, and a warning is already written to the console.
----
# A definition the store cannot encode is accepted on a maintained table kept in memory

A maintained table (a table whose rows the engine derives from a query) can be hosted in memory while its definition is saved in a key-value store. The store saves a changed definition from a schema-change event, after the statement has finished, so a failure there is only logged.

```sql
create table src (id integer primary key, v text) using store;
create table mt (id integer primary key, v text, constraint ck check (v <> 'z')) using memory maintained as select id, v from src;
alter table mt add constraint ck2 check (v <> '<unpaired surrogate>');  -- succeeds, not saved
create unique index mt_v on mt (v);                                     -- succeeds, not saved either
```

Observed with a scratch spec: both writes of the saved definition fail with "cannot store persisted schema text containing an unpaired surrogate", because each write contains the whole definition. After a reopen the table has only `ck`, and a duplicate `v` is accepted.

## Expected

Every statement that changes the saved definition of a maintained table is refused before it changes anything, if the store cannot save the result. `create materialized view`, renames and tag changes on the view already do this through `assertCatalogObjectPersistable`. Adding a constraint, creating an index, and changing the tags of a constraint, column or index do not.
