description: A schema change is now saved before its statement returns, so an app that exits right afterwards keeps it, and a statement whose change could not be saved now reports an error. Review the change.
architecture: docs/store-catalog-persistence.md
files:
  - packages/quereus/src/core/database.ts                         # _withMutex, holdingMutex, finishSavingSchemaChanges, serializedIteration, _runInImplicitTransaction, tearDown
  - packages/quereus/src/schema/catalog-persistability.ts         # whenSchemaPersisted(db): asks every registered module
  - packages/quereus/src/vtab/module.ts                           # the new optional hook
  - packages/quereus-store/src/common/store-module-base.ts        # enqueuePersist, whenSchemaPersisted
  - packages/quereus-isolation/src/isolation-module.ts            # the forward
  - packages/quereus-isolation/src/hook-policy.ts
  - packages/quereus-store/test/view-mv-persistence.spec.ts       # new test
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts        # changed test
  - packages/quoomb-cli/src/repl.ts
  - packages/quoomb-web/src/worker/quereus.worker.ts
  - docs/view-persistence.md
  - docs/module-authoring-schema-changes.md
difficulty: medium
----
# A schema change is saved before its statement returns

Catalog writes started by schema-change events are queued in `StoreModule`. The statement used to return without waiting for the queue, so an app that exited, or closed only the `Database` or only the provider, could lose the change.

## What was built

- **The hook.** `VirtualTableModule.whenSchemaPersisted?(): Promise<void>` resolves once every announced schema change is durable and rejects if saving one failed. `StoreModule` waits for `persistQueue`. `IsolationModule` forwards the call.
- **Statements.** A schema-change listener in `Database` sets a flag. `_withMutex` and `serializedIteration` check it at the end of a statement, after the implicit transaction and before the mutex is released, and call the hook only if it is set. If the statement already failed, its own error wins and the failed save is logged.
- **`Database.close()`** always calls the hook first, then finishes the teardown, then rejects if saving failed.
- **A failed write** is still logged and the queue goes on. The first failure is remembered, reported once with code `IOERR` as *A schema change is in effect for this session but was not saved: …*, and cleared.
- **quoomb-cli** awaits `db.close()` before it exits, with exit code 1 if that rejects. It no longer prompts on a closed readline, which it could reach now that exit is not immediate.
- **quoomb-web** calls `storeModule.closeAll()` after `db.close()` and clears its store references, so that a later initialization builds a new store module.
- **Docs and comments** that called these writes fire-and-forget were corrected, in more places than the ticket listed.

## Where this differs from the ticket

- **`_runInImplicitTransaction` does not wait**, although it used `_withMutex`. Its caller `refillLoadedTable` undoes the refill when it rejects, so a failed save would have undone a refill that had already committed. The flag stays set, so the next statement or `close()` waits and reports.
- **The changed test uses a statement.** The old one called `markMaterializedViewBehind`, which is not a statement and so cannot reject. It now alters the source table with only the write of the stale-view list failing, and still checks that the next event writes the list again.

## Tests

- `view-mv-persistence.spec.ts`, *create view returns once the view is saved, so a session that is never closed keeps it*: a delayed catalog `put`, the isolation wrapper, and a second module on the same storage.
- `mv-rehydrate-adopt.spec.ts`, *a list write that fails fails its statement, and is made again at the next schema event*: the failure path.
- `hook-parity.spec.ts` already walks the policy record, so it covers the forward's presence.

Run and passing: every package's tests, the logic tests in memory and in store mode, eslint, the test-file typechecks of the affected packages, `docs:check` and `bench:gate`. The four `*-strict` legs of `yarn check` and the bundled app builds were not run.

## Checked by hand, with no test

A throwaway script over the built packages confirmed each of these:

- With the hook removed from the module, the view is lost.
- An `eval` iterator stopped after its first row still saves a view created earlier in the same call.
- `setViewTags` followed only by `db.close()` saves the tags.
- With saves failing, a statement that fails for its own reason reports that reason; a following write that changes no schema succeeds; and `close()` rejects while the database is closed.

The REPL was run with `.exit`, with end of input and with piped statements. The web worker's `close()` was only typechecked, not run in a browser. The process-exit reproduction on LevelDB from the original ticket was not repeated.

## Known limits, worth a look

- `ingestExternalRowChanges` and its batch variant take the mutex themselves and do not wait. A schema event raised there is saved by the next statement or by `close()`.
- A `commit` that ends an explicit transaction holding a `refresh` queues a shorter stale-view list without raising an event, so it does not wait. A crash then costs one recompute, not data.
- `StoreModule.closeAll()` does not report a remembered failure; it is only logged there, as before.
- A failure caused by a call that is not a statement is reported by the next statement as its own, even if a later write has repaired it since.
