description: When a database with on-disk storage is closed while a materialized view is marked as behind its sources, reopening it now recomputes the view instead of trusting the out-of-date rows on disk.
prereq: feat-a-host-can-mark-a-materialized-view-behind-its-sources
architecture: docs/mv-backing-host.md
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts    # computeStaleMvSet (the change), persistStaleMvSetIfChanged (NOTE)
  - packages/quereus/src/index.ts                                    # exports storedRowsMayDiffer
  - packages/quereus-store/src/common/store-module.ts                # comment only
  - packages/quereus-store/src/common/key-builder.ts                 # comments only
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts           # atomic-commit domain block
  - docs/mv-backing-host.md                                          # § Cross-module atomicity
  - docs/mv-ingestion.md                                             # § Marking a view behind its sources
difficulty: easy
----
# Reopening a store recomputes a view that was marked behind

## What changed

`computeStaleMvSet` now names a view that is stale **or** behind, using the engine's existing predicate `storedRowsMayDiffer`, which `@quereus/quereus` now exports. That one list feeds both the crash-durable set and the clean-shutdown marker. A view on it is refilled on reopen, so the mark itself is not stored.

No event handling changed: `onEngineSchemaChange` already recomputes the list on every event, and marking and unmarking both send `materialized_view_behind`. The requested `NOTE:` about batching the synced write is at `persistStaleMvSetIfChanged`.

## Tests added (`mv-rehydrate-adopt.spec.ts`, atomic provider)

- *an MV marked behind its sources refills after a clean close / after a crash*: a source row the view never saw is present after reopen, a planted extra row is gone, and maintenance is live.
- *an MV marked behind and then refreshed adopts*: the planted extra row survives, so there was no refill.

## Checked by reading, not tested

- A view that reads a marked view is marked by the same call, before the first event is sent, so it is on the list too.
- Non-atomic providers use the same function for the marker payload. No behind-specific test covers that path.

## Known gaps

- **Uncommitted refresh: real, and filed.** The ticket asked whether a refresh shortens the durable list before its rows commit. It does. In an explicit transaction, a simulated crash after the refresh made the next session adopt the old rows, for both `stale` and behind. Filed as `tickets/fix/bug-uncommitted-refresh-clears-durable-stale-entry.md`; not fixed here.
- **Crash just after marking.** The list is written asynchronously, while the outside change the mark describes may already be on disk. A crash in between loses the mark. `docs/mv-backing-host.md` now says a host that needs the mark to survive a crash awaits `StoreModule.whenCatalogPersisted()`.

## Validation

Builds of `@quereus/quereus` and `@quereus/store`, `@quereus/store` typecheck, `@quereus/quereus` lint, `docs:check`, and the tests of every workspace all pass. The workspace tests were run in separate commands rather than as one `yarn test`. `yarn test:store` was not run.
