description: When a database with on-disk storage is closed while a materialized view is marked as behind its sources, reopening it now recomputes the view instead of trusting the out-of-date rows on disk.
architecture: docs/mv-backing-host.md
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts    # computeStaleMvSet, unimportedMvs, rehydrateCatalog's tail
  - packages/quereus/src/index.ts                                    # exports storedRowsMayDiffer
  - packages/quereus-store/src/common/key-builder.ts                 # comments only
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts           # atomic-commit domain block
  - docs/mv-backing-host.md                                          # § Cross-module atomicity
  - docs/view-persistence.md                                         # Rehydrate phasing
  - docs/mv-ingestion.md                                             # § Marking a view behind its sources
----
# Reopening a store recomputes a view that was marked behind

`computeStaleMvSet` names every materialized view whose stored rows cannot be trusted on reopen: stale, marked behind its sources, or (added in review) not importable at the last rehydrate. The list feeds both the crash-durable set and the clean-shutdown marker, and a view on it is refilled on reopen. The behind mark itself is not stored.

## Review findings

**Checked:** the implement diff; the engine's mark, settle, rollback and announce paths in `database-materialized-views.ts` (all state is set before the first event, readers of a marked view are marked by the same call, and a rollback marks again and announces it); the listener, rehydrate and close paths in the store; the comments and docs that describe the stale set.

**Found and fixed here**

- *A view that failed to import dropped off the list.* If a session could not plan the view's body (for example, a function it uses was not registered), the view was no longer a maintained table, so the list was rewritten without it. The next session that could plan it adopted the old rows and served wrong results. Reproduced on atomic and non-atomic providers, both for a marked view and for an ordinary view whose source was written in the middle session. The defect predates this ticket, but it defeats the ticket's guarantee and is fixed in the same function. The store now keeps the failed names on the list, and `rehydrateCatalog` waits for that write to finish before returning, so a crash in that session is covered on an atomic provider. One regression test added, covering the ordinary view, the atomic provider and the crash. The non-atomic and marked cases failed before the fix and were not re-run after it; they use the same list.
- *Docs.* `mv-backing-host.md` said "stale" covered both flags only in the "rest of" a section whose gate 5 comes earlier; it now covers the whole section. `view-persistence.md` still defined stale-at-close without the new cases.

**Already filed, not re-filed:** `bug-uncommitted-refresh-clears-durable-stale-entry` (in `fix/`), a refresh shortening the durable list before its rows commit. Its site and analysis match the code.

**Tripwires:** the implementer's `NOTE:` at `persistStaleMvSetIfChanged` (one synced write per mark and per refresh that ends one) is in place. None added.

**Accepted limit:** a crash between marking and the queued write loses the mark. `mv-backing-host.md` documents it, with `whenCatalogPersisted()` as the remedy.

**Tests:** the implementer's three were kept; each pins a distinct outcome. No new tickets were needed.

**Validation:** `@quereus/quereus` build, lint and tests (11,500) passed, run before the review fix, which changes no engine code. After the fix, these passed: `@quereus/store` build, typecheck and tests (2,035), `docs:check`, and the tests of the packages that depend on `@quereus/store` directly (the LevelDB, IndexedDB, React Native and NativeScript plugins, sync, sync-coordinator, quoomb-web). The other workspaces' tests and `yarn test:store` were not run in this review.
