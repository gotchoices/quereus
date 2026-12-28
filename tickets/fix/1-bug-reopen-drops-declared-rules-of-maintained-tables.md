description: After closing and reopening a stored database, a table maintained from a query has silently lost its CHECK, UNIQUE and foreign key rules and its indexes, so rows that break those rules are accepted.
architecture: docs/mv-constraints.md
files:
  - packages/quereus/src/schema/manager.ts                               # maintainedImportFromTableStmt, importMaterializedView
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts       # buildBackingTableSchema, adoptMaterializedView
  - packages/quereus-store/src/common/store-module-schema-sync.ts        # rehydrateCatalog
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
difficulty: medium
repro: verified
severity: corruption
likelihood: normal-use
tradeoffs: Restoring the rules at reopen means deciding what to do when rows stored without them now break them, which could make a database that opens today report errors.
----
# A maintained table is rebuilt at reopen from its query, not from its saved declaration

The catalog entry of a maintained table holds its full `create table … maintained as` text with constraints, followed by its `create index` lines. At reopen, `maintainedImportFromTableStmt` takes only the query, column list, module and tags from it. `buildBackingTableSchema` then builds the table from the shape of the query, with an empty list of CHECKs and no UNIQUE, foreign key or index. Nothing is reported.

Still present on 0ce7277da (2026-12-28). Wanted for the release being prepared.

## Reproduction (2026-12-24, commits 0bf6ea84c and f3ed2e78f, and tag v6.4.0)

Atomic and non-atomic in-memory providers, wrapped in `IsolationModule` and bare. No crash is involved.

```sql
create table src (id integer primary key, v integer) using store;
insert into src values (1, 1), (2, 2);
create table mt (id integer primary key, v integer, constraint ck check (v > 0), constraint uq unique (v))
  using store maintained as select id, v from src;
create index mt_v on mt (v);
insert into src values (3, -5);   -- refused by ck
```

Call `closeAll()`, reopen and run `rehydrateCatalog`. It reports no errors. `mt` now has no CHECK, no UNIQUE and no index, and `insert into src values (3, -5)` is accepted. A declared foreign key is lost in the same way.

The damage grows from there:

- **The saved text loses the rules too.** The entry still lists them after the reopen, but `analyze`, renaming a source column, `add constraint` or re-creating the index rewrites it from the reduced table.
- **Indexes stop being maintained but stay on disk.** After `alter table mt drop maintained` and another reopen, the old index is used again and a lookup misses rows that exist.
- **Re-creating the index** builds over the old entries, and an ordered scan returns a row twice.

A maintained table whose import fails, for example because a function is not registered yet, has the same index problem until it imports again.

## Expected

After a reopen, a maintained table has the constraints and indexes its saved entry declares, and maintenance enforces and updates them. If rows stored in the meantime break a constraint, the reopen reports it. It neither drops the rule silently nor treats it as verified (`docs/module-capabilities.md` § Constraint verification state).

Two things to settle:

- Databases reopened by an affected version may already hold violating rows, or a catalog entry without its rules. The latter cannot be recovered.
- An index store left from an affected session cannot be trusted and has to be rebuilt once.
