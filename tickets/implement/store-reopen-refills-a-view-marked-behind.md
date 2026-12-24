description: When a database with on-disk storage is closed while a materialized view is marked as behind its sources, reopening it must recompute the view rather than trust the out-of-date rows on disk.
prereq: feat-a-host-can-mark-a-materialized-view-behind-its-sources
architecture: docs/mv-backing-host.md
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts    # computeStaleMvSet, persistStaleMvSetIfChanged, onEngineSchemaChange, trustBacking
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - docs/mv-backing-host.md                                          # § Cross-module atomicity, the durable stale-MV set and the clean-shutdown marker
difficulty: easy
----

# Reopening a store recomputes a view that was marked behind

## Background

On reopen, `StoreModule` may *adopt* a materialized view's stored rows instead of recomputing them. It refuses for views that were stale when the previous session ended, using one list, `computeStaleMvSet()`. The list is saved in two ways: the crash-durable stale set (storage providers with atomic batches) and the payload of the clean-shutdown marker (the others). It is recomputed on every engine schema-change event.

The prerequisite ticket adds a second reason a view's stored rows can be wrong: a host marked it *behind* its sources (`TableDerivation.behind.mark` is set), which is separate from `stale`. The mark is memory only. Without this ticket, a reopened store would adopt the behind rows and serve them as current.

## The change

`computeStaleMvSet` includes a view when it is stale **or** behind. Nothing else has to change: the mark and its clearing both announce `materialized_view_behind`, and `onEngineSchemaChange` recomputes the set after every event whatever its type. A view on the list is refilled from its body on reopen, which makes it current, so the mark itself does not need to be stored. Update the doc comments that say the set holds only `derivation.stale` views.

Each transition costs one synced write on an atomic provider. Leave a `NOTE:` at `persistStaleMvSetIfChanged`: if a host marks and refreshes at high frequency and this write shows up, batch it.

## Edge cases & interactions

- **Marked, closed cleanly, reopened**: recomputed; a source row the view had not seen is present. *Test, on an atomic provider.*
- **Marked, then a crash (no clean close)**: the same, through the durable set. *Same test, parameterised if the spec file already has a crash helper.*
- **Marked, refreshed, closed, reopened**: adopted again, not refilled. *Test.*
- **A view that reads a marked view** is marked too by the prerequisite's cascade, so it is on the list. *Inspection.*
- **Refresh not yet committed.** `refreshMaintainedTable` clears the flag and announces it before the transaction commits, so the shortened list could reach disk before the refreshed rows; a crash in between would let the next session adopt old rows. This ordering predates the mark and applies to `stale` too. It was read from the code, not reproduced. Check it: if it is real, file a `bug-` ticket in `tickets/fix/` covering both flags, and do not fix it here. *Inspection.*

## TODO

- Extend `computeStaleMvSet` and its comments; add the `NOTE:`.
- Add the reopen tests.
- Update `docs/mv-backing-host.md` § Cross-module atomicity where it defines the stale set.
- `yarn workspace @quereus/store run build` and its `test`, then `yarn test`, `yarn docs:check`.
