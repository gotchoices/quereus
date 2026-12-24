description: If a program opens a stored database and creates a table, or closes again, before loading the saved schema, the store forgets which materialized views were out of date, and the next load silently serves their old rows.
prereq: bug-uncommitted-refresh-clears-durable-stale-entry
architecture: docs/mv-backing-host.md#cross-module-atomicity
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts      # onEngineSchemaChange, persistStaleMvSetIfChanged, ensureSchemaSubscription, rehydrateCatalog
  - packages/quereus-store/src/common/store-module-catalog.ts          # readDurableStaleMvSet, consumeCleanShutdownMarker, loadCatalogEntries
  - packages/quereus-store/src/common/store-module.ts                  # closeAll writes the marker and the list
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - docs/mv-backing-host.md                                            # § Cross-module atomicity, "The two trust bases"
difficulty: medium
repro: verified
severity: wrong-result
likelihood: unusual
----
# A session that has not rehydrated overwrites the stale list it never read

`StoreModule` keeps the names of materialized views whose stored rows may lack source changes, in the durable list (`\x00meta\x00stale_mvs`, atomic providers) and in the clean-shutdown marker (`\x00meta\x00clean_shutdown`, all providers). `rehydrateCatalog` reads them to decide which stored rows it can adopt without recomputing. A module starts listening for schema events at `db.registerModule`, which is before that read, and nothing it writes before then takes account of what is on disk.

## What was reproduced (2026-12-24, in-memory providers as in `mv-rehydrate-adopt.spec.ts`)

A first session leaves `mv` stale, or marked behind, with a source row it lacks, and crashes. Then:

- **An event before the read** (atomic provider): open a new module, run `create table memt (a integer primary key)` (a memory table is enough), then `rehydrateCatalog`. The event wrote `[]` over `["main.mv"]`, so the old rows are adopted: `select id from mv` returns 1 where the body yields 1, 2.
- **A session that never rehydrates** (atomic and non-atomic): open a new module and call `closeAll()`. It writes `[]` to the marker, and to the list on an atomic provider. The next session's `rehydrateCatalog` adopts the old rows. On the non-atomic provider the crash had left no marker, which should have forced a recompute; the empty session supplied one.

Both were seen for a stale view and for one marked behind. The prerequisite ticket's prototype did not change either result.

`docs/store.md` recommends calling `rehydrateCatalog` right after registration, and `quoomb-web` does, so this needs a caller that runs DDL first or that opens and closes without loading.

## The same loss inside `rehydrateCatalog` (added 2026-12-24)

Recomputing a view during `rehydrateCatalog` recreates its table, which announces `table_added`. The listener then writes the list from a record that knows nothing of what is on disk. Observed with two views, `a1` and `a2`, both on the list at open: the only write during `rehydrateCatalog` was `[]`, made when `a1`'s new store was still empty and `a2` still held its old rows. A crash at that point was not simulated; by reading, the next open would adopt both.

The design below covers this if the record is seeded from `rehydrateCatalog`'s read before the first import: the engine attaches the derivation only after the fill has been written, so a name stays until its own view is refilled. Add a test for it.

By reading only: a view can also be recomputed without being on the list, for example because the view it reads was recomputed. Its table is recreated empty and its entry saved before the fill, so a crash in between could leave an empty table that the next open adopts. Seeding does not cover that. Check it, and either put the name on the record before the import or file it.

## Expected

Until a session has loaded a stored view, what it writes must be no more trusting than what it found.

## Design

The prerequisite ticket gives the module a persistent record of names (`staleMvRecord` in `store-module-schema-sync.ts`, updated by `updateStaleMvRecord`), in which a name stays for as long as the database holds no maintained table of that name. This ticket seeds that record from disk, once per subscription, before the first write of the list or the marker:

- atomic provider, list present and readable: the names on it;
- otherwise, marker present and readable: the names in it;
- otherwise (neither, or the one consulted is unreadable): every materialized view in the persisted catalog, since the next open would have recomputed them all. An unreadable *list* must not fall through to the marker, matching `rehydrateCatalog`.

The seeded names then leave by the ordinary rules: a view this session created, refilled or adopted is maintained with its flags clear, so it is dropped from the record. A new store has no entries, so nothing is seeded.

Constraints:

- The engine's notifier does not wait for listeners, so the seed has to run on `persistQueue`, ahead of the catalog writes of the event that triggers it. Otherwise a view created by that event is already in the catalog when the seed reads it.
- The list written by such an event must be computed after the seed has run, not when the event is dispatched.
- Do not read storage at `registerModule`: a module that is registered and never used should not open its catalog store. Seed at the first event or at `closeAll`.
- `rehydrateCatalog` consumes the marker. If it runs before any seed, its own read serves as the seed and must not be repeated, because the marker is then gone and the third rule would name every view.
- `closeAll` on a module that was never registered has no database, but writes the same files, so it needs the seed too.

## Tests

In `mv-rehydrate-adopt.spec.ts`, each failing today: DDL before `rehydrateCatalog` on an atomic provider; open and close without rehydrating on a non-atomic provider after a crash. Existing tests that expect `[]` in a first session cover the case where nothing should be seeded.

## TODO

- Add the failing tests
- Seed the record as above
- Document in `docs/mv-backing-host.md` § Cross-module atomicity what a session may write before it has rehydrated
- Run `yarn workspace @quereus/store run test`, then `yarn workspace @quereus/store run build`, `yarn test`, and `yarn lint`
