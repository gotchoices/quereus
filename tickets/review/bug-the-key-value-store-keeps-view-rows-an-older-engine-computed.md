---
description: After an upgrade that fixes a wrong query result, a materialized view in the key-value store kept the rows the old release computed. The store now records which version of the query rules filled its views, and fills them all again once when that changes.
architecture: docs/mv-backing-host.md#cross-module-atomicity
files:
  - packages/quereus-store/src/common/store-module-catalog.ts   # `StaleMvEntry`, `isCurrentStaleMvEntry`, `takeStaleMvNames`, `decodeStaleMvNames`, `writeStaleMvEntry`
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # `writeStaleMvNames`; `rehydrateCatalog` and `seedStaleMvRecord` are unchanged
  - packages/quereus-store/src/common/store-module.ts   # `closeAll`
  - packages/quereus-store/src/common/key-builder.ts   # format described at the two entry names
  - packages/quereus/src/index.ts   # exports `BUILTIN_SEMANTICS_EDITION`
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - docs/mv-backing-host.md   # new § The edition in the store's two entries
  - docs/releasing.md
  - docs/module-authoring.md
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: medium
---

# What was built

`@quereus/store` trusts the stored rows of its views because of one of two internal catalog entries: the saved set of stale views (`stale_mvs`, when the provider commits several stores in one step) or the clean-shutdown marker (`clean_shutdown`, otherwise). Both held a JSON array of view names. Both now hold `{"edition":2,"stale":["main.v"]}`, where `edition` is the engine's `BUILTIN_SEMANTICS_EDITION`.

- **Reading** (`decodeStaleMvNames`) accepts only that shape with the current edition. Anything else, the old array and a higher number included, answers "nothing vouches". The existing path for that case then puts every view on the record of stale views, and `rehydrateCatalog` fills them again.
- **Writing** (`writeStaleMvEntry`) always uses the current edition. `closeAll` and the incremental write of the saved set both go through it.
- **One warning per open.** `takeStaleMvNames` now decodes only the entry it relies on. Before, on a provider with a common commit, it parsed both and could warn twice.

# What differs from the ticket's direction

The store code had changed since v6.4.0, where the ticket was written. Two of its points needed no code:

- A view that cannot be loaded already goes on the record before the last write of `rehydrateCatalog`.
- The comparison that skips an unchanged write is held in memory and never read from disk, so the first write of a session always happens. Its comment now says so.

The ticket expected the new edition to reach the disk only after all views are filled. It can be there earlier, because each fill first writes the view's name to the saved set. That is sound, since the views not filled yet are among the names. The crash test below checks it.

# Tests

All in `mv-rehydrate-adopt.spec.ts`, not in `view-mv-persistence.spec.ts` as the ticket proposed: the helpers for planted rows, both kinds of provider and simulated crashes are there. New block "rows an engine of another semantics edition computed":

- "are recomputed at the first open only, with one warning": both kinds of provider, each with the edition before the current one and with the bare array. The planted row is gone after the first open. A row planted after that open survives the second, which shows that the test looks at trusted rows and that nothing is filled twice.
- "are recomputed by the second open when the source is missing at the first": both kinds of provider.
- "are never adopted after a crash at any write of the first open": a view over a view, stopped after every single write.

With the comparison of the edition disabled, the three tests that depend on it fail.

Existing tests: the two helpers that read the entries now check the edition and return the names, and two tests that write a trusted marker by hand use the new format. No assertion was loosened.

# Validation

Every suite that `yarn test` runs passes (run in parallel parts, with `performance-sentinels.spec.ts` alone afterwards), as do the lint and test type check of `packages/quereus`, the type check of `packages/quereus-store`, `tsc -b tsconfig.build.json` and `yarn docs:check`.

`yarn test:store` was not run. Its SQL files do not reopen a store; the reopen path is covered by the `@quereus/store` and LevelDB plugin suites.

# Known gaps

- **Back to an older version that stops at a bad moment.** On a provider with a common commit, if the older version stops during its first open, after it filled a view and before it wrote its array, this version's entry is still there and the older version's rows are trusted. Nothing in this version can detect that. It is in the docs.
- **The warning also appears for a database without views**, once per change of edition, because the entry is read before the catalog. It is harmless but says "every materialized view will be recomputed".
- **Application functions, collations and types are not covered**, only what is built in. `feat-store-backing-vouches-derivation-stamp` (backlog) would cover them. It is in the docs.
- **The first open rebuilds the index stores of every view with rules or indexes**, as for any view on the record. The existing `NOTE:` at `repairMaintainedTables` describes that cost; an upgrade now makes it happen for all such views at once.
- `.release-notes.pending.md` said that the store is not covered. I corrected it, but the file is gitignored, so it is not in the diff.
