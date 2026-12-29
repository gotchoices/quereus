description: A schema change is now saved before its statement returns, so an app that exits right afterwards keeps it, and a statement whose change could not be saved reports an error.
architecture: docs/store-catalog-persistence.md
files:
  - packages/quereus/src/core/database.ts                         # _withMutex, finishSavingSchemaChanges, serializedIteration, tearDown
  - packages/quereus/src/schema/catalog-persistability.ts         # whenSchemaPersisted(db)
  - packages/quereus/src/vtab/module.ts                           # the optional hook
  - packages/quereus/test/lifecycle.spec.ts
  - packages/quereus-store/src/common/store-module-base.ts        # enqueuePersist, whenSchemaPersisted
  - packages/quereus-isolation/src/isolation-module.ts            # the forward
  - packages/quoomb-cli/src/repl.ts
  - packages/quoomb-web/src/worker/quereus.worker.ts
  - docs/view-persistence.md
  - docs/module-authoring-schema-changes.md
----
# A schema change is saved before its statement returns

The store queues the catalog writes that schema-change events start. Statements used to return without waiting for that queue, so an app that exited, or closed only the `Database` or only the provider, could lose the change.

- An optional module hook, `VirtualTableModule.whenSchemaPersisted()`, resolves once every announced change is saved and rejects if one could not be. The store implements it and the isolation wrapper forwards it.
- The engine calls it at the end of each statement that changed the schema, before releasing the execution mutex, and always from `Database.close()`.
- A failed save rejects the statement with *A schema change is in effect for this session but was not saved: …*. A statement that failed for its own reason keeps its own error, and the failed save is logged.
- quoomb-cli waits for `db.close()` before it exits. quoomb-web closes the store module after the database.

Design and limits are in `docs/view-persistence.md` and `docs/module-authoring-schema-changes.md`.

## Review findings

**Fixed in this pass**

- *`close()` hid a failed save.* When `close()` stopped an open row iterator whose call had changed the schema, and the save failed, the iterator took the failure and only logged it. `close()` then resolved, although it is documented to reject. Reproduced with a script. A statement that fails while the database is closing now leaves the wait to `close()`, which always makes it (`finishSavingSchemaChanges`). Added one test to `lifecycle.spec.ts`: *close() reports a schema change the iterator it stopped could not save*.
- *Stale comment* in `rehydrateCatalog` (`store-module-schema-sync.ts`) said that only `closeAll` or `whenCatalogPersisted` waits for its last write. Corrected.

**Checked, nothing to change**

- *Statement paths.* `exec`, `eval`, prepared statements, `beginTransaction`/`commit`/`rollback` and the materialized-view refresh sweep all go through the two places that wait. A script confirmed that an iterator stopped early reports a failed save and still frees the mutex.
- *Deadlock.* The wait holds the execution mutex, so I read the bodies of the queued catalog tasks. None runs a statement or takes the mutex. The rule is stated at `enqueuePersist` and in the hook's documentation.
- *`_runInImplicitTransaction` not waiting.* Correct: its caller `refillLoadedTable` undoes its own part on any rejection, and would do that after the commit.
- *Callers that now see a statement reject after its change took effect.* Bundle import and export check for an open transaction before they roll back. Sync stops at the failed change, and when it retries, it finds the change already in the catalog and counts it as applied, although it may still be unsaved. Before this ticket the same failure was not reported at all, so no ticket.
- *The apps.* Statements piped into the REPL ran in order, and it exited with code 0. The web worker was read, not run in a browser.
- *Tests from the implement stage.* Both check behaviour through real storage, and were kept.
- *Docs.* Read `view-persistence.md` and every documentation line the change added, and searched the docs, READMEs and the affected sources for remaining claims that these writes are fire-and-forget or swallowed. None found.

**Known limits from the implement stage, accepted**

- Row ingestion from outside the engine, and calls such as `setTableTags`, do not wait. The next statement or `close()` does, and may report their failure as its own. Documented in `docs/view-persistence.md`.
- A `commit` that only shortens the list of stale views does not wait. A crash then costs one recompute.
- `StoreModule.closeAll()` logs a failed save and does not reject. `db.close()`, which comes first, does.

**Tripwires:** none added. The one conditional concern, two databases sharing one store module, already has an accepted-tradeoff `NOTE:` at `StoreModuleBase.whenSchemaPersisted`.

**New tickets:** none. The one defect found was fixed here.

**Validation:** every package's tests, the engine logic tests in store mode, `yarn lint`, `yarn typecheck`, `yarn docs:check` and `yarn build` pass. Not run: the four `*-strict` test legs of `yarn check`, and the original process-exit reproduction on LevelDB.
