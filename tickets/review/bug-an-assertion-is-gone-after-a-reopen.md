---
description: In a database kept by the key-value store, a rule made with `create assertion` disappeared without a message when the database was closed and opened again. It is now saved and enforced after a reopen, or reported as not loaded. `create assertion if not exists` is new.
architecture: docs/view-persistence.md
files:
  - packages/quereus/src/schema/manager.ts   # `ImportedCatalog`, `importAssertion`, `compileImportedAssertion`
  - packages/quereus/src/schema/ddl-generator.ts   # `generateAssertionDDL`
  - packages/quereus/src/schema/assertion.ts   # `unverified`
  - packages/quereus/src/schema/catalog-persistability.ts   # `assertRenameDependentAssertionsPersistable`
  - packages/quereus/src/planner/analysis/assertion-classifier.ts, packages/quereus/src/planner/analysis/assertion-plan.ts
  - packages/quereus/src/runtime/emit/create-assertion.ts, packages/quereus/src/runtime/emit/assertion-rename-helpers.ts
  - packages/quereus/src/parser/parser.ts   # `createAssertionStatement`, `assertionDefinition`
  - packages/quereus/src/vtab/module.ts   # `CatalogObjectKind`, `CatalogObject`
  - packages/quereus-store/src/common/key-builder.ts, packages/quereus-store/src/common/store-module-catalog.ts, packages/quereus-store/src/common/store-module-schema-sync.ts
  - packages/quereus-store/test/assertion-persistence.spec.ts, packages/quereus/test/assertion-import.spec.ts
  - docs/view-persistence.md   # new section "Assertions at a reopen"
difficulty: hard
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What was wrong

The store hears of an assertion only through schema events. It ignored `assertion_added`, `_modified` and `_removed`, and `importCatalog` refused `create assertion`. After a reopen the assertion was gone, `RehydrationResult.errors` was empty, and commits that broke the rule were accepted.

# What it does now

**Store.** An assertion is saved under `\x00assertion\x00{schema}.{name}`, as views are under their key. The schema listener writes and deletes the entry. `rehydrateCatalog` imports assertions in a fourth phase, after tables, views and materialized views, and names them in `RehydrationResult.assertions`. The check that refuses a definition the store can never write (text with an unpaired surrogate) now covers assertions, at `create assertion` and at a rename that rewrites one.

**Engine.** `generateAssertionDDL` writes the live condition. `importAssertion` compiles the body first, refuses one that writes, and only then creates the schema and registers the assertion with `unverified: true`. The planner takes no facts from an unverified assertion; enforcement ignores the flag.

**`create assertion if not exists`.** A name in use leaves the existing assertion alone. The condition is still validated, as for `create view if not exists`. An `assertion` item inside `declare schema` does not accept the words.

# How to try it

```sql
create table t (id integer primary key, x integer) using store;
create assertion a1 check (not exists (select 1 from t where x < 0));
-- close, open, rehydrateCatalog
insert into t values (1, -1);   -- Integrity assertion failed: a1
```

# Decisions the ticket did not make

- **The import compiles as far as emission, not only planning.** Planning does not look up collations. With a plan-only check, an assertion naming a collation the host had not registered yet was imported, and every later write to its table failed with `no such collation sequence`. It now goes to `errors` and writes work.
- **An assertion that reads a materialized view which failed to load is reported too.** The view's table is there with its old rows, but nothing maintains it, so the assertion would be listed as loaded and never checked. The store passes the views that are not loaded to the existing import option `pendingDerivations`, and the engine refuses an assertion that reads one.
- **Importing over a live assertion of the same name** keeps the live one when its condition is the same, so a second `rehydrateCatalog` is harmless, and throws when it differs.
- **A store whose catalog holds only assertions counts as having no rows** (`holdsNoRelations`, formerly `holdsNoObjects`), so it is not treated as needing the one-time repair of maintained tables.

# The ticket's "not verified" item

That nothing clears or copies an assertion record so that the flag is lost: checked by reading, and one test. The only code that copies a live record is `reregisterRewrittenAssertion` (rename), which spreads it and keeps the flag. `apply schema` that drops and creates an assertion goes through `create assertion` and does lose it, as the ticket says; that belongs to `bug-assertion-created-over-violating-rows-is-used-as-fact` (backlog).

# Tests

New `packages/quereus-store/test/assertion-persistence.spec.ts`:

| Test | Verifies |
|---|---|
| is enforced after a reopen | the ticket's example |
| stays dropped | `drop assertion` deletes the entry |
| is saved with the names a rename gave its table and column | the entry holds the rewritten condition |
| can read a view and a materialized view | phase 4 comes after phases 2 and 3 |
| is not used by the planner as a fact about the stored rows | a row that breaks the rule is still found by a query |
| is reported, not enforced and kept in the catalog while a table it reads is missing | memory table; create both again, then drop, removes the entry |
| is reported, and does not stop writes, while a collation it names is not registered | the import compiles as far as emission |
| is reported while a materialized view it reads could not be loaded | a view whose host function is missing; enforced again once it is registered |
| can have the name of a table | separate keys |
| leaves the catalog unchanged when it is loaded | same bytes after a second reopen |
| matches its declaration, so apply schema does not create it again | `diff schema` is empty |
| is left alone by create assertion if not exists at every open | the pattern for applications |

New `packages/quereus/test/assertion-import.spec.ts`, without the store: DDL round trip; a refused import leaves no schema; a body that writes is refused; a live assertion of the name is kept, or another definition refused; the flag survives renames.

Added to existing files: `isolated-store.spec.ts` (enforced after a reopen through the isolation layer), `lone-surrogate-keys.spec.ts` (create and rename refused), `key-builder.spec.ts` (surrogate in the name; classification of every kind of key), `assertion-as-premise.spec.ts` (unverified gives no facts), `parser.spec.ts` and `95-assertions.sqllogic` (`if not exists`). `index-ddl-roundtrip.spec.ts`, `emit-missing-types.spec.ts` and `emit-roundtrip-property.spec.ts` only follow the changed types.

# Validation (2026-12-29)

All passed on the final source: `packages/quereus` 11,671 tests (23 pending) and lint; store mode 434 tests, run as four parallel parts of `logic.spec.ts` and `numeric-canonical.spec.ts`, the only two files that read the store flag; `quereus-store` 2,211 and its type check; `quereus-isolation` 512; `quereus-sync` 885; `sync-client`, `sync-coordinator`, the four storage plugins, `quereus-bundle`, `sample-plugins` and `quereus-vscode`; `tsc -b`; `docs:check`.

The tests of `plugin-loader`, `quoomb-cli`, `quoomb-web` and `shared-ui`, and the type checks of all packages other than `quereus` and `quereus-store`, passed before the last change (the one about a materialized view that failed to load) and were not repeated. The build of the three bundled apps and the `*-strict` runs were not done.

# Gaps

- The new specs were not run against the code before this ticket, so that the example failed there is from reading. The test for a materialized view that failed to load was seen to fail without its fix.
- **An older version opening a newer database** (one error per assertion, the rest loads) is from reading `classifyCatalogKey` at v6.4.0. It was not run.
- **A rename does not reach a saved assertion that is not loaded.** Its entry keeps the old name, so it stays in `errors` until the assertion is created again. Seen in a run, and documented.
- An assertion saved for a logical schema that reads only physical tables makes a later deploy of that schema fail, as the ticket describes. It is documented, not fixed; views have the same fault.

# Noticed

- `create assertion` itself accepts an unregistered collation, after which writes to the table it reads fail until it is dropped. Seen in a run, in memory and in the store, and present before this change. Added as a row to `bug-assertions-are-trusted-skipped-or-checked-wrongly` (backlog).
- In a store table, an assertion that compares with `committed.t` accepts what it should refuse, before and after a reopen. That is `bug-store-committed-ref-sees-uncommitted-rows` (backlog).
- `docs/optimizer-fd.md` is 3 words below its size cap. One sentence there was shortened to fit the new line.
- The release notes are in `.release-notes.pending.md`, which git ignores, so they do not appear in the diff.
