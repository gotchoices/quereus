---
description: In a database kept by the key-value store, `create assertion` works until the database is closed. After a reopen the rule is gone without a message, and commits that break it are accepted.
architecture: docs/view-persistence.md
files:
  - packages/quereus-store/src/common/key-builder.ts   # the reserved key prefixes, `classifyCatalogKey` (324)
  - packages/quereus-store/src/common/store-module-catalog.ts   # the entries for views and maintained tables are the model
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # `rehydrateCatalog` (131), `dispatchSchemaChange` (455)
  - packages/quereus/src/schema/manager.ts   # `importCatalog` (3481), `importDDL` (3520)
  - packages/quereus/src/schema/ddl-generator.ts, packages/quereus/src/schema/assertion.ts, packages/quereus/src/schema/catalog-persistability.ts
  - packages/quereus/src/planner/analysis/assertion-classifier.ts, packages/quereus/src/runtime/emit/create-assertion.ts
  - packages/quereus/src/parser/parser.ts   # `createAssertionStatement` (3182): no `if not exists`
  - docs/view-persistence.md, docs/store.md, docs/schema.md, docs/sql-ddl.md
repro: read in the source at v6.4.0. Nothing was run.
severity: corruption
likelihood: normal-use
difficulty: hard
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

```sql
create table t (id integer primary key, x integer) using store;
create assertion a1 check (not exists (select 1 from t where x < 0));
-- close, open, rehydrateCatalog
insert into t values (1, -1);   -- accepted; expected "Integrity assertion failed: a1"
```

`assertion_info()` is empty, and so is `errors`.

# Why

An assertion belongs to the engine and not to a module, so the store hears of it only through schema events. It ignores `assertion_added`, `_modified` and `_removed`, and `importDDL` has no branch for `create assertion`.

# Expected

An assertion is enforced after a reopen, or its loss is reported in `errors`.

# Direction

Assertions are saved the way views are.

**Store.** A key `\x00assertion\x00{schema}.{name}`. The listener writes and deletes it. `rehydrateCatalog` imports assertions in a fourth phase, after tables, views and materialized views; `RehydrationResult` gains `assertions`. The check that runs before a statement (`assertCatalogObjectPersistable`) covers assertions, so one that cannot be saved is refused when it is created or when a rename changes it.

**Engine.**

- `generateAssertionDDL` writes the live expression, so a body changed by a rename is saved in its new form.
- `importAssertion` plans the body before it registers it, and refuses a body that writes (`rejectStoredBodyWrites`). Every commit that changes a table compiles every assertion, so one that cannot be planned would stop all writes. The schema is created only after the body was planned; an empty schema left behind would make a later `apply schema` of a logical schema of that name fail.
- `IntegrityAssertionSchema.unverified` is set by the import. `classifyAssertionForHoisting` leaves such an assertion out, so the planner never assumes that the stored rows satisfy it. Enforcement ignores the flag.

**`create assertion if not exists`.** Today an application has to create its assertions again after every open. With this change that statement fails with "already exists" at the second open. `create table`, `create view` and `create index` have `if not exists`; `create assertion` gets it in the same release, with the same meaning: a name in use leaves the existing one alone. The release notes name it.

# Edge cases

- **The body reads a memory table,** or a table of a logical schema that is deployed after the reopen: the assertion goes to `errors` and is not enforced. Its entry stays. `drop assertion` cannot remove it, because it is not registered; create the table and the assertion again, then drop it.
- **The body needs a function of the host, or a `schema_path`:** register or set it before `rehydrateCatalog`.
- **`apply schema` at every open:** the assertion matches its declaration, so nothing is created again.
- **Rows that already break the rule** are not reported at the reopen. A commit that touches the table fails until they are corrected, as for any assertion.
- **A table and an assertion with one name:** the keys differ.
- **An assertion in a logical schema that reads only physical tables** does load, and creates a physical schema of that name, so a later deploy of the logical schema is refused. Views have the same fault today.

# Formats

**The store's catalog gets a new kind of entry.** Existing entries do not change. A database written before this change opens as before; its assertions were never saved and have to be created once more. An older version that opens a newer database takes the entry for a table entry, reports one error for each, loads the rest and does not enforce the assertion. Rows it writes can break the rule; the `unverified` flag covers that. `BUILTIN_SEMANTICS_EDITION` does not rise.

# Tests

- `packages/quereus-store/test/assertion-persistence.spec.ts` (new): the example (fails today); drop; rename of a table and of a column; a body over a view and over a materialized view; no planner fact from a restored assertion; a memory table; a shared name; the same bytes after a second reopen; no difference against a declared schema; `if not exists` at every open.
- `isolated-store.spec.ts`: the same through the isolation layer. `lone-surrogate-keys.spec.ts` and `key-builder.spec.ts`: definitions that cannot be saved, and the classification of keys.
- `packages/quereus/test/assertion-import.spec.ts` (new): import and DDL without the store; a refused import leaves no schema behind; a body that writes is refused.
- `test/optimizer/assertion-as-premise.spec.ts`, `test/index-ddl-roundtrip.spec.ts`, `parser.spec.ts`.

# Related

- `bug-assertion-created-over-violating-rows-is-used-as-fact` (backlog) can use the same `unverified` flag. Until it lands, an assertion that `apply schema` drops and creates again is trusted without a look at the rows.
- `bug-materialized-view-reload-runs-nested-write` (backlog) asks whether the import of an assertion should refuse a body that writes. Here it does.
- `bug-lens-redeploy-breaks-assertion-reading-lens-view` (backlog) becomes easier to meet, since an assertion now lives on across sessions.

# Not verified

- That nothing in the engine clears or copies an assertion record in a way that loses the flag.
