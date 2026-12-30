---
description: In a database kept by the key-value store, a rule made with `create assertion` disappeared without a message when the database was closed and opened again. It is now saved and enforced after a reopen, or reported as not loaded. `create assertion if not exists` is new.
architecture: docs/view-persistence.md
files:
  - packages/quereus/src/schema/manager.ts   # `importAssertion`, `compileImportedAssertion`
  - packages/quereus/src/schema/ddl-generator.ts   # `generateAssertionDDL`
  - packages/quereus/src/schema/assertion.ts   # `unverified`
  - packages/quereus/src/schema/catalog-persistability.ts
  - packages/quereus/src/planner/analysis/assertion-classifier.ts
  - packages/quereus/src/parser/parser.ts   # `createAssertionStatement`, `assertionDefinition`
  - packages/quereus-store/src/common/key-builder.ts, packages/quereus-store/src/common/store-module-catalog.ts, packages/quereus-store/src/common/store-module-schema-sync.ts
  - packages/quereus-store/test/assertion-persistence.spec.ts, packages/quereus/test/assertion-import.spec.ts
  - docs/view-persistence.md   # § Assertions at a reopen
difficulty: hard
---

# What changed

**Store.** An assertion is saved under `\x00assertion\x00{schema}.{name}`, written and deleted by the schema listener as views are. `rehydrateCatalog` imports assertions in a fourth phase, after tables, views and materialized views, and names them in `RehydrationResult.assertions`. A definition the store can never write is refused at `create assertion` and at a rename that rewrites one.

**Engine.** `importCatalog` accepts `create assertion`. The body is compiled as far as emission before anything is registered. One that does not compile, that writes, or that reads a materialized view that failed to load is refused, and the store reports it in `errors` and keeps its entry. An imported assertion is marked `unverified`: it is enforced, but the planner takes no facts from it.

**SQL.** `create assertion if not exists` leaves an existing assertion of that name alone.

Limits are in `docs/view-persistence.md` § Assertions at a reopen: a body over a memory table is reported at every open, `drop assertion` and renames do not reach an entry that was not loaded, and an older version reports one error for each saved assertion. The release notes are in `.release-notes.pending.md`, which git ignores.

## Review findings

**Checked**

- The whole implement diff, before the handoff, and the code around it: the commit-time evaluator and its cache, the assertion fact cache, the drop guards, the rename propagation, the wait for saved schema changes at the end of a statement, `unloadedViews`, `StoredViewReads`, the repair of lost rules, and every reader of assertion records.
- Reopens of my own through the store, in a temporary spec that is deleted: text with quotes, a line break, blobs and negative numbers in the condition; a grouped CTE; a body without tables; a mixed-case materialized view and schema; a view over a memory table that is created later; a view over a materialized view that failed to load; a condition changed by `apply schema`; a column renamed to a reserved word; `drop table`, `drop column` and `drop materialized view` refused after the reopen; a second `rehydrateCatalog` in one session. All behaved as documented.
- That `unverified` is not lost: the rename spreads the record, and no other code copies one. The planner reaches assertion facts only through `classifyAssertionForHoisting`, which tests the flag.
- The tests. Each verifies a behaviour the ticket names or a branch in the import. None was cut and none added.
- Docs: `view-persistence.md`, `store.md`, `schema.md`, `sql-ddl.md`, `sql.md`, `optimizer-fd.md`, `module-capabilities.md`, the store README and the release notes match the code, apart from the sentence below.

**Fixed here**

- `docs/view-persistence.md` said the logical-schema problem comes from an assertion *declared* in a logical schema. Those are ignored by the deploy and never saved. It comes from `create assertion` in one. The text now says that, and how to recover.
- An overlong line in the comment on `rehydrateCatalog`.

**Filed**

- `bug-a-saved-view-or-assertion-blocks-the-next-deploy-of-its-logical-schema` (backlog). After a reopen, a view or assertion that was created in a logical schema and reads only physical tables makes `apply schema` of that schema fail. The implementer left this as documented behaviour. I reproduced it for both. For assertions it is new with this ticket, because they were not saved before.

**Seen, not filed**

- `apply schema` of a logical schema ignores `assertion` items in its declaration without a message. The comment in `lens-compiler.ts` states this as the scope of the first version, so it is a decision already made.
- `create assertion` accepts an unregistered collation, and assertions over `committed.t` do not work in a store table. Both are in backlog tickets the handoff names.

**Tripwires:** none. The conditional concerns at the changed sites already have a `NOTE:`.

**Not checked:** a v6.4.0 build opening a newer database was not run. The branch for unknown keys is unchanged and leads to one error per entry.

# Validation (2026-12-29)

All passed: `packages/quereus` lint and 11,671 tests (23 pending); `yarn typecheck` over all packages; `quereus-store` 2,211; `quereus-isolation` 512; `quereus-sync` 885; `plugin-loader` 119; `quoomb-cli` 64; `quoomb-web` 68; `docs:check`; and 33 tests of `logic.spec.ts` in store mode, those whose file name contains `ssert`, `rename` or `schema`. The full store-mode run was done by the implementer and not repeated, since the review changed only a comment and a doc. The build of the bundled apps and the `*-strict` runs were not done.
