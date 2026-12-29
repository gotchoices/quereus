---
description: After an upgrade that fixes a wrong query result, a materialized view in the key-value store kept the rows the old release computed. The store now records which version of the query rules filled its views, and fills them all again once when that changes.
architecture: docs/mv-backing-host.md#cross-module-atomicity
files:
  - packages/quereus-store/src/common/store-module-catalog.ts   # `StaleMvEntry`, `isCurrentStaleMvEntry`, `takeStaleMvNames`, `decodeStaleMvNames`, `writeStaleMvEntry`
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # `writeStaleMvNames`
  - packages/quereus-store/src/common/store-module.ts   # `closeAll`
  - packages/quereus-store/src/common/key-builder.ts
  - packages/quereus/src/index.ts   # exports `BUILTIN_SEMANTICS_EDITION`
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - docs/mv-backing-host.md   # § The edition in the store's two entries
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: medium
---

# What was built

`@quereus/store` trusts the stored rows of its views because of one of two internal catalog entries: the saved set of stale views (`stale_mvs`, when the provider commits several stores in one step) or the clean-shutdown marker (`clean_shutdown`, otherwise). Both now hold `{"edition":2,"stale":["main.v"]}`, where `edition` is the engine's `BUILTIN_SEMANTICS_EDITION`. An entry with any other content, including the bare array of names that versions up to 6.4.0 wrote, vouches for nothing: every stored view goes on the record of stale views and is filled again once, with one warning.

# Known limits

All but the second are in docs/mv-backing-host.md.

- On a provider that commits in one step, going back to an older version that stops during its first open, after filling a view and before writing its own entry, leaves this version's entry over the older version's rows. This version cannot detect that.
- The warning also appears once for a database without views.
- Changed application functions, collations and types are not noticed. `6-bug-store-ignores-a-changed-collation-version` and `feat-store-backing-vouches-derivation-stamp` (both in the backlog) concern this.
- Only views are computed again, not the indexes of ordinary tables.

## Review findings

**Checked by reading** the diff of `ticket(implement): bug-the-key-value-store-keeps-view-rows-an-older-engine-computed` and the code around it:

- *Every way an entry is written.* There are three writes (the marker and the set in `closeAll`, the set in `writeStaleMvNames`), and all use `writeStaleMvEntry`. Each waits for `seedStaleMvRecord`, which names every view in the catalog when the old entry is not accepted. So the current edition never reaches the disk without the names of the views not filled yet, also in a session that never loads the catalog. No defect.
- *Crashes.* Between the delete of the marker and the first write, and between the two writes of `closeAll`, what is left on disk is either the old entry or nothing. Both lead to a refill. No defect.
- *A view that fails to load.* It stays on the record and is filled by a later session. No defect.
- *Skipping an unchanged write.* The comparison value is never read from disk, so an entry of another edition is always replaced. No defect.
- *Error handling, types, duplication, resources.* The content is checked as `unknown` before use, one function reads and one writes, a failure to read the catalog still rejects, and nothing new is held open. No findings.
- *Tests.* The seven new cases each cover a separate behaviour, and the sentinel that survives the second open shows that they look at trusted rows. None cut, none added.

**Fixed in this pass (minor, documentation).** The new section did not say that only views are computed again. A partial index stores the result of its `where` clause, so a release that changes how such a clause compares leaves its entries out of date. The effect is limited: the store does not use partial indexes to answer queries, only to enforce uniqueness, and the clause accepts comparisons, `in` and arithmetic but no functions or `like`. I added this limit to docs/mv-backing-host.md.

**Major findings.** None, and no new ticket. The rebuild of existing partial indexes was already asked for in `bug-a-partial-unique-index-accepts-duplicates-or-refuses-a-column-change` (backlog); I added there that raising the edition does not do it.

**Tripwires.** None new. The cost of rebuilding the indexes of every view on the record is already described by the `NOTE:` at `repairMaintainedTables`; an upgrade now reaches it for all such views at once.

**Left as it is.** The warning for a database without views. It is correct that nothing vouches for the rows, it appears once per change of edition, and avoiding it would mean reading the catalog before the entry is judged.

**Docs.** Read the changed parts of invariants.md, module-authoring.md, mv-backing-host.md, releasing.md and schema.md, and searched the other docs and package READMEs for descriptions of the two entries. None is out of date.

**Validation.** All pass: the `@quereus/store` type check and its 2193 tests, `tsc -b tsconfig.build.json`, the lint and test type check of `packages/quereus`, `yarn docs:check`, and every other suite of `yarn test`, run in parallel parts with `performance-sentinels.spec.ts` alone at the end. `yarn test:store` was not run: its SQL files do not reopen a store, which is the only path this change affects.
