---
description: After an upgrade that fixes a wrong query result, a materialized view in the key-value store keeps the rows the old release computed. The store checks that it was closed properly, but not which version of the engine filled the view.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/mv-backing-host.md#cross-module-atomicity
files:
  - packages/quereus-store/src/common/store-module-catalog.ts   # `consumeCleanShutdownMarker` (443), `writeDurableStaleMvSet` (485), `readDurableStaleMvSet` (505)
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # `rehydrateCatalog`: `trustBacking` (~160), phase 3, and the rewrite of the stale set after it
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION`, to be exported for the store
  - packages/quereus-store/test/view-mv-persistence.spec.ts
  - docs/mv-backing-host.md
repro: read in the source at v6.4.0. Nothing was run.
severity: wrong-result
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

`@quereus/store` keeps no derivation stamps. When it opens a database, it uses a view's stored rows as they are if their columns fit the definition and one of these holds:

- The provider commits several stores in one step, and the view is not in the saved set of stale views.
- The provider does not, and the clean-shutdown marker is present and does not name the view.

Neither says which engine computed the rows. After an upgrade that corrects a query result, the wrong rows are used again.

# Expected

After an upgrade to a release with a higher `BUILTIN_SEMANTICS_EDITION`, every stored view is filled again once at the first open. After that, opening is as fast as before.

# Direction

**Put the edition inside the two entries that carry the trust**, not in a third one. Today both hold a JSON array of view names. They become an object: `{"edition": 2, "stale": ["main.v"]}`.

- Reading accepts only that shape with the current edition. Anything else, including the old array and any other number, means "trust nothing": every view is filled again. That is what unreadable content already does.
- Writing always uses the current edition: the marker at a clean close, the saved set wherever it is written today.
- One function writes and one reads the shape, used by both entries.
- The saved set is written again after phase 3, once the views are filled. If the process stops before that, the entry still has the old edition and the next open fills them again. Nothing has to be tracked between.
- The comparison that skips an unchanged write must see the edition, or the entry would keep the old one and every open would fill all views.

**A view that could not be loaded in phase 3 goes into the stale set** before that write. Otherwise its rows, which nobody computed again, would count as current at the next open.

# Why not a third entry with the edition

An older release does not know it and would leave it alone. Take a store that the new release opened, then the old one, then the new one again. The third entry says "current", though the old release maintained the views in between. With the edition inside the entries the old release rewrites both of them as arrays, and the new one sees that.

# Edge cases

- **The old release opens a store the new one wrote.** It finds an object where it expects an array, warns, and fills all views. That is safe and slower.
- **No views in the database.** Nothing is filled. The entry is still written with the new edition.
- **A crash during the first open after the upgrade.** The views are filled again at the next open.
- **A view over a view.** Trust is already decided for each view, and a filled one makes those that read it fill as well.
- **A database that is only read.** The first open after an upgrade writes, as every open that consumes the marker does today.

# Formats

The content of two internal entries of the store's catalog changes. No table, view or index entry does. A store of any earlier release opens. The cost is one fill of each view.

# Tests

- `view-mv-persistence.spec.ts`, for a provider that commits in one step and for one that does not: fill a view, put a row into its backing that the body would not produce, close, rewrite the entry with the edition before the current one, open. The planted row is gone. With the current edition it stays, which proves that the test looks at trusted rows.
- The entry as an array, as an older release writes it: every view is filled, and there is one warning.
- A view whose source is missing at the first open and back at the second: it is filled at the second.
- After one open with an old edition, the second open fills nothing.

# Related

`feat-store-backing-vouches-derivation-stamp` (backlog) gives the store real stamps, which contain the edition. It helps a provider without a common commit after a crash. This ticket is the smaller step and does not wait for it.

# Not verified

- That the stale set is written after phase 3 on every path, also when a view failed to load. The comment at the end of `rehydrateCatalog` says it is recomputed there.
