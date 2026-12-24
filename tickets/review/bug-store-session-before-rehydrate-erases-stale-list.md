description: Opening a stored database and creating a table, or closing it again, before loading the saved schema no longer makes the store forget which materialized views were out of date, so the next load recomputes them instead of serving old rows.
architecture: docs/mv-backing-host.md#a-session-that-has-not-rehydrated
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts      # seedStaleMvRecord, ensureStaleMvRecordSeeded, recordMvRefill, persistStaleMvSetIfChanged, rehydrateCatalog
  - packages/quereus-store/src/common/store-module-catalog.ts          # takeStaleMvNames, readMvNames, loadMaterializedViewNames
  - packages/quereus-store/src/common/store-module-base.ts             # runOnPersistQueue
  - packages/quereus-store/src/common/store-module.ts                  # closeAll seeds before it writes
  - packages/quereus-store/src/common/key-builder.ts                   # comments only
  - packages/quereus/src/schema/manager.ts                             # ImportCatalogOptions.beforeRefill, importMaterializedView
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - docs/mv-backing-host.md
  - docs/view-persistence.md
  - docs/schema.md
  - docs/module-authoring.md
difficulty: medium
----
# A session starts its stale-view record from what the last one left

`StoreModule` keeps a record of materialized views whose stored rows may lack source changes. It writes the record to a durable list (atomic providers) and to the clean-shutdown marker (all providers), and a reopen adopts the stored rows of any view not named. A module could write either one before it had read them, and so erase names.

## What changed

- **The record is seeded from disk, once per `Database` the module serves.** `seedStaleMvRecord` reads the list, or the marker, or falls back to every view in the persisted catalog, by the rules in the ticket. It runs on `persistQueue` at the first schema event, at `rehydrateCatalog` or at `closeAll`, whichever comes first.
- **A list write queued before the seed has landed waits for it** and writes the names of that moment plus those found.
- **`rehydrateCatalog` decides trust from the record.** Its separate reading of the list and marker is gone. A non-atomic provider is still trusted for one rehydrate per session only.
- **A view is named before it is refilled.** This is the case the ticket had by reading only, and it is real: a view not on the list can be refilled, and a crash during that leaves an empty table that the next open adopts. The engine now awaits a new import option, `beforeRefill`, before it drops or creates anything, and the store makes the name durable there.

## Two decisions to check

- **Seeding deletes the marker**, which the ticket did not ask for. Before, a session that never rehydrated left the previous session's marker in place, so after a crash that marker vouched for views it had never seen. This reproduced on a non-atomic provider and has a test. The cost is that such a session, if it crashes, makes the next one recompute every view.
- **`beforeRefill` is a public engine option.** The alternative was to write the list from the store's own `destroy` and `create` hooks, which cannot tell a refill from an ordinary drop.

## Tests added (`mv-rehydrate-adopt.spec.ts`)

| Test | Verifies |
| --- | --- |
| `runs DDL first and then rehydrates` (atomic and non-atomic, stale and behind) | An event before the read does not cost the view its place on the list. The two non-atomic cases passed before the change too |
| `closes without rehydrating` (same four settings) | `closeAll` carries the names over |
| `crashes: the marker of the clean close before it no longer vouches for its views` | The marker is taken by a session that never rehydrates |
| `reads an unreadable durable list as naming every stored MV` | The list does not fall through to the marker |
| `a crash after any write of a rehydrate leaves every MV correct at the next open` | Copies the stores after each write of a rehydrate and reopens every copy. Covers the two-view loss in the ticket. With `beforeRefill` disabled it fails on the unlisted views |

All failed before the change except the two noted.

Checked with a throwaway spec, since deleted: a catalog store with 15 ms reads and writes, so that several events arrive before the seed lands; a catalog read that fails at the first event or at `closeAll`; one module instance used for a second `Database`; and a module wrapped in `IsolationModule`.

## Known gaps

- **A source written while its stored view is not loaded is not recorded.** Reproduced and filed as `bug-source-written-while-its-view-is-not-loaded`.
- **A failed list write is logged, and the refill goes on.** `recordMvRefill` uses `enqueuePersist` like the other list writes, so the name may not be durable in that case.
- **A dropped view can stay on the list** if the last session named it and this one drops its own view of that name before the seed lands. By reading only. The effect is an unused name, which leaves when a view of that name is next created.
- **Costs.** A session's first event now reads the catalog store on every provider, and an atomic provider writes the list once more early in a session. `rehydrateCatalog` makes a synced write for each view it refills; one that adopts everything writes the list once, as before.
- **Not touched, by reading only:** a store used by an atomic provider, then a non-atomic one, then an atomic one again keeps the first session's list, which the third would trust. § Rejected alternatives in `docs/mv-backing-host.md` says trust never depends on the capability staying the same.

## Validation

- Every workspace's tests pass, `@quereus/store` with 2,054, as do the `@quereus/quereus` and `@quereus/store` builds, the store typecheck, `yarn lint` for the engine (the only package with a real lint) and `docs:check`.
- Store mode (`yarn test:store`) ran as five parallel shards that together hold the same 11,495 tests and 30 pending as the previous ticket's run. Four tests hit their time limits while other projects held the processor at 100 %, and none failed an assertion. Three passed when rerun with less beside them. `93.4-view-mutation.sqllogic` passed only with its 30 s limit raised, taking 49 s with this change and 49.5 s on the committed store code. It is reported in `tickets/.pre-existing-error.md`. A run on an idle machine would confirm it.
