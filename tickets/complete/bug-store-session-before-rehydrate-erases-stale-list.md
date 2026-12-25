description: Opening a stored database and creating a table, or closing it again, before loading the saved schema no longer makes the store forget which materialized views were out of date, so the next load recomputes them instead of serving old rows.
architecture: docs/mv-backing-host.md#a-session-that-has-not-rehydrated
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts
  - packages/quereus-store/src/common/store-module-catalog.ts
  - packages/quereus-store/src/common/store-module-base.ts
  - packages/quereus-store/src/common/store-module.ts
  - packages/quereus/src/schema/manager.ts
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - docs/mv-backing-host.md
difficulty: medium
----
# A session starts its stale-view record from what the last one left

`StoreModule` keeps a record of materialized views whose stored rows may lack source changes, and a reopen adopts the stored rows of any view not on it. A session now takes the names the last session left on disk before it writes the record anywhere, once per `Database` the module serves. If nothing on disk can be trusted, the record names every view in the persisted catalog.

- The names are taken at the first schema event, at `rehydrateCatalog` or at `closeAll`, whichever comes first. The clean-shutdown marker is deleted at that moment, so it cannot vouch for a session that later crashes.
- `rehydrateCatalog` trusts every view not on the record. On a provider without an atomic commit it does so for one rehydrate per session.
- The engine awaits `ImportCatalogOptions.beforeRefill` before it drops or creates anything to recompute a view, and the store makes the view's name durable there.

## Review findings

**The two decisions the handoff asked about** both stand. Deleting the marker when the names are taken is needed for correctness, and its cost is only a recompute after a crash. `beforeRefill` is the right place because the engine alone knows that a drop belongs to a refill.

**Fixed here**

- **A list write that failed was never tried again.** The value used to skip unchanged writes had already moved on, so later events with the same names wrote nothing, and a crash any time later in the session served old rows. A failed write now clears that value and the next schema event writes again. This predates the ticket. One test added.
- **An atomic provider, then a non-atomic one, then an atomic one** (listed in the handoff by reading only). Reproduced: the third session trusted the first one's list and served a row the source lacked. A non-atomic session now deletes the list when it takes the names, which makes true what § Rejected alternatives in `docs/mv-backing-host.md` already claimed. One test added.
- **Docs and comments**: `docs/module-authoring.md` did not mention `beforeRefill`; a comment in `closeAll` still said `rehydrateCatalog` consumes the marker; the comments and `docs/mv-backing-host.md` now cover the two fixes.

Both new tests fail on the source as it was before this review.

**Recorded, not filed**

- A view kept in memory is always recomputed, so it costs one synced write at every open although it has no stored rows to protect. `NOTE:` at `recordMvRefill` in `store-module-schema-sync.ts`.

**Left as they are**

- A refill goes on when the write naming the view fails. Harm needs a failed write and then a crash before the next one, and the retry above shortens that time. Failing the import instead would leave the view an unmaintained table for the whole session.
- A dropped view can stay on the list if it is dropped before the names are read. It costs an unused name.
- A source written while its view is not loaded is already in `fix/` as `bug-source-written-while-its-view-is-not-loaded`.

**No new tickets.** Everything found was fixed, already filed, or conditional.

**Also checked, nothing found**: events that arrive while the names are being read and the order of the writes they queue; a second rehydrate in one session, where the engine refuses a view already loaded before it reaches `beforeRefill`; one module instance used for a second `Database`; a second `closeAll`; a failed read of the catalog at the first event and at `closeAll`. These were checked by reading, apart from what the existing tests run. The implementer's tests each cover a separate behaviour, so none were cut.

## Validation

- `@quereus/store`: 2,056 passing. Its build and typecheck, the engine lint and `docs:check` pass.
- Every other workspace ran, in parallel parts on a machine kept at 90 to 100 % by another project. Two tests failed and passed when rerun with less beside them: an eviction test in `sync-coordinator` that asserts after a fixed 300 ms sleep, and a property test in the engine that passed its 120 s limit. Both are in `tickets/.pre-existing-error.md`.
- Store mode: only `logic.spec.ts` and `numeric-canonical.spec.ts` read the store setting, so those two ran against the rebuilt store. All pass except `93.4-view-mutation.sqllogic`, which went over its 30 s limit. That is already tracked by `debt-view-mutation-logic-file-outgrew-its-time-limit`; with the limit raised, as its entry says to do, it passed in 15 s.
