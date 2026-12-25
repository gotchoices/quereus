description: If a stored table was changed while a materialized view over it was not loaded in the program, the next session served the view's old rows; the store now notes such views before the change so that the next session recomputes them.
prereq:
architecture: docs/mv-backing-host.md#the-record-of-stale-views
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # nameUnloadedReaders, nameReadersOfPendingWrites, nameReadersOfPlainView, writeStaleMvNames, recordMvRefill, rehydrateCatalog, dispatchSchemaChange
  - packages/quereus-store/src/common/stored-view-reads.ts          # new: which names each stored view reads, from the catalog alone
  - packages/quereus-store/src/common/store-module-catalog.ts       # holdsTableDefinition, holdsViewDefinition, readCatalogDDL
  - packages/quereus-store/src/common/key-builder.ts                # parseViewCatalogKey, parseTableCatalogKey
  - packages/quereus-store/src/common/store-module.ts               # create, tearDownTableStorage, closeAll
  - packages/quereus-store/src/common/store-module-alter.ts         # canChangeViewRows, alterTable
  - packages/quereus-store/src/common/store-module-rename.ts        # renameTable
  - packages/quereus-store/src/common/store-table-base.ts           # StoreTableModule.nameUnloadedReaders, beforeDirectWrite
  - packages/quereus-store/src/common/store-table.ts                # update, applyExternalRowChanges
  - packages/quereus-store/src/common/backing-host.ts               # replaceContents
  - packages/quereus/src/schema/manager.ts                          # tryAdoptPreExistingBacking, importMaterializedView
  - packages/quereus/src/index.ts                                   # exports collectTableRefsInAst
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - packages/quereus-store/test/stored-view-reads.spec.ts           # new
  - docs/mv-backing-host.md                                         # § A view that is not loaded (new), § The record of stale views, § Order of the durable writes, gate 4
  - docs/invariants.md                                              # MV-024
difficulty: medium
----
# Writes to a source are now recorded while a stored view over it is not loaded

`StoreModule` keeps a record of the materialized views whose stored rows may lack source changes; `rehydrateCatalog` adopts the stored rows of every view that is not on it. A view that is in the persisted catalog but not loaded in the database (the session has not rehydrated, its schema was detached, or its import failed) could not get onto that record, so a change to its source left no trace.

Now, before a stored table or a plain view changes, every unloaded view that may read it goes on the record, and on an atomic provider the change waits until the durable set holds the name. A view whose sources were left alone is still adopted. `docs/mv-backing-host.md` § A view that is not loaded has the rules, the table of call sites and the known limits.

## What differs from the ticket this came from

- **Rehydrating inside an open transaction needed more than the check in `tryAdoptPreExistingBacking`.** Refusing the adopt causes a refill, and the refill stores rows computed from uncommitted ones at once. Under the isolation wrapper a crash before the commit, or a rollback, then left the view ahead of its source with no name on the record. So the import now registers the engine's existing `_markStaleIfUndone` for a refilled view, as attach and refresh do, and `recordMvRefill` keeps the name until the coordinator's next commit when a transaction is open.
- **`view_added` names readers too**, when the catalog holds another definition of that view. The ticket listed only the removal and lens events.
- **`create` names readers unless the catalog already holds the same definition**, so a brand-new table counts when an unloaded view reads its name.
- **`rehydrateCatalog` consults the live record**, not a copy taken at its start, because refilling one view can name the next. It also reads the catalog entries as a `persistQueue` task.
- **`closeAll` waits for `persistQueue` before it takes the names**, because queued tasks can now add some.
- `StoreTable.update` does have branches that write directly with no transaction open. No SQL I tried reached them, a mid-transaction `alter table` included. They are covered by the same one-line call.

## Tests added

In `mv-rehydrate-adopt.spec.ts`:

| Test | What it verifies |
| --- | --- |
| `recomputes the view after a crash at any write: …` (18 cases) | After a crash following any single write of the session, the next session serves what a refresh would yield. One case per kind of change: insert, insert through two plain views, insert inside a `with` clause, `applyExternalRowChanges`, drop and create, rename, `set collate`, declared with another collation, upstream view recreated, plain view recreated, the view's own table; insert before a rehydrate in the same transaction (plain, and isolated with commit and with rollback); and four with the schema detached |
| `recomputes the view after a clean close without an atomic provider: …` (2 cases) | The names reach the clean-shutdown marker too |
| `still adopts the view after a crash when …` (3 cases) | A declaration with no write, a rolled-back write and a write to an unrelated table cost no recompute |
| `a crash after any write of a rehydrate leaves a chain of MVs correct, though only its first was named` | Naming stays active during a rehydrate (`a1`, `b3`, `c2`, `d4`) |

In `stored-view-reads.spec.ts`: five cases for when a view counts as reading anything (a name missing from the catalog, a schema that does not hold the table, a body that does not parse) and when it does not, including plain views that read each other.

I disabled these one at a time, and each removal failed at least one test: the naming at commit, direct writes, `alterTable`, `renameTable`, `tearDownTableStorage`, `create` and the plain-view events; the naming during rehydrate; the engine check; the undo mark; and the wait for the commit. The direct writes (`update`, `applyExternalRowChanges`, `replaceContents`) were disabled together, so no test isolates `update` or `replaceContents`. Nor does one isolate the wait added to `closeAll`. In the crash cases, points where the source does not exist yet (halfway through a drop or rename) are skipped, because the view fails to import there; the last point must import cleanly.

## Validation

I ran the suites split over parallel processes, not through the single `yarn test` and `yarn test:store` commands.

- Engine: 11,518 passing. Store: 2,097. Isolation 489, sync 879, sync-coordinator 141, sync-client 118, LevelDB 89, IndexedDB 179, and the remaining packages: all passing.
- Store mode: all 401 logic tests pass, and so does every other spec except `numeric-canonical.spec.ts`. In a process of its own, a hook in that spec times out on a cold import; its 22 tests pass once the import is warm.
- `@quereus/sync` had one timeout beside five other suites and passed when rerun.
- Library and app builds, lint and typecheck pass. `yarn docs:check` fails on `docs/types.md`, which this ticket does not touch.
- The three failures above are in `tickets/.pre-existing-error.md`.
- After those runs I changed only a doc comment in `database-materialized-views.ts` and rebuilt the libraries.

## Gaps to look at

- "Crash" means reopening a copy of in-memory stores. No real storage backend was crashed.
- The arm for `lens_view_removed` and `lens_view_replaced` has no test. A temporary probe showed that redeploying a lens put the detached view that reads it on the durable set, and that without the arm the set stayed empty.
- Two lens cases are still missed, and both are in the docs: an unqualified reference to a lens view when the catalog holds a table or view of the same name, and a lens first deployed, with a different body, in a session that has not rehydrated.
- `lens_view_replaced` fires for every surviving lens view of a deploy, changed or not, so each deploy costs a recompute of the unloaded views that read one.
- If the durable set cannot be written, the failure is only logged and the change goes ahead. `bug-store-change-cut-short-is-trusted-at-reopen` (backlog) covers that.
- **Tripwire:** while any stored view is not loaded, each commit asks the coordinator about every open table. Recorded as a `NOTE:` at `nameReadersOfPendingWrites`.
- `nameUnloadedReaders` waits for `persistQueue`, so a task on that queue must never call it. The doc comment says so; nothing enforces it.
