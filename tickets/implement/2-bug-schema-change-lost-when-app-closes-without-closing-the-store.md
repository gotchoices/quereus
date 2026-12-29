description: If an app exits, or closes only the database or the storage provider, right after a schema change, the change can be lost or half saved. Make each statement wait until its change is saved, and report it if saving fails.
architecture: docs/store-catalog-persistence.md
files:
  - packages/quereus/src/vtab/module.ts                           # VirtualTableModule: the new optional hook; assertCatalogObjectPersistable's comment calls persistence fire-and-forget
  - packages/quereus/src/core/database.ts                         # _withMutex, serializedIteration, registerModule, tearDown
  - packages/quereus-store/src/common/store-module-base.ts        # enqueuePersist, whenCatalogPersisted
  - packages/quereus-isolation/src/isolation-module.ts            # wireSchemaLifecycleForwards
  - packages/quereus-isolation/src/hook-policy.ts                 # WRAPPER_HOOK_POLICY
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts        # "a list write that fails is made again at the next schema event"
  - packages/quoomb-cli/src/repl.ts                               # 'close' handler exits without awaiting db.close()
  - packages/quoomb-web/src/worker/quereus.worker.ts              # close
  - packages/quereus-plugin-leveldb/README.md
  - packages/quereus-plugin-indexeddb/README.md
  - packages/quereus-store/README.md
  - docs/view-persistence.md
  - docs/module-authoring-schema-changes.md
difficulty: medium
repro: verified
severity: wrong-result
likelihood: normal-use
----
# A schema change is saved before its statement returns

Many catalog writes are started by schema-change events and queued on `StoreModule`'s `persistQueue`. The statement returns without waiting. Only `StoreModule.closeAll()` and `whenCatalogPersisted()` wait for the queue; `Database.close()` and the provider's `closeAll()` do not.

Reproduced on 2026-12-28 at commit 0ce7277da, on LevelDB behind `IsolationModule` with one process per attempt, three attempts each. Every attempt that ended with `db.close()` and `provider.closeAll()`, or with a plain process exit, went wrong; none that ended with `StoreModule.closeAll()` did. `create view` is lost. `create materialized view` comes back as a plain table that no longer follows its source. After `alter table src alter column v set collate nocase`, a view that filters on `v` without returning it keeps its old rows in every later session.

## Design

Built in a scratch copy: with it, all of the endings above saved the change in every attempt, for the statements named above and for `set tags`.

- **A module hook.** Add an optional `whenSchemaPersisted?(): Promise<void>` to `VirtualTableModule`: resolves once every schema change announced so far is durable, and rejects if saving one failed. `StoreModule` implements it by awaiting `persistQueue`. `IsolationModule` forwards it, and `WRAPPER_HOOK_POLICY` lists it as `'mirrors'`.
- **Who calls it.** The engine, at the end of each statement, after its implicit transaction has finished and before the execution mutex is released. `_withMutex` and `serializedIteration` are the two places every statement passes. Set a flag from the schema-change notifier and call the hook only when the flag is set, so a statement that changes no schema pays for one boolean.
- **After a failed statement** wait too, but let the statement's own error win and log the other.
- **`Database.close()`** makes the same call first in `tearDown`. That covers programmatic changes that hold no mutex, such as `schemaManager.setTableTags`. If saving fails, finish the teardown and then reject.
- **Failure.** `enqueuePersist` keeps logging and keeps the queue going, and also remembers the first failure, which the next `whenSchemaPersisted` throws and clears. The message says that the change is in effect for this session but was not saved. The change is not undone: its transaction has already committed.
- **The apps.** `repl.ts` awaits `db.close()` before `process.exit`. The web worker calls `storeModule.closeAll()` after `db.close()` and clears its references. The LevelDB and IndexedDB READMEs show `StoreModule.closeAll()` as the way to close, and say what it adds: on a provider without an atomic commit, the clean-shutdown record that lets the next open skip recomputing views.

Tradeoff: each schema change now takes as long as its catalog writes. A synchronous notifier with awaited listeners was considered and rejected: it would make every event site asynchronous.

## Edge cases & interactions

- **Deadlock.** A `persistQueue` task must never run a statement on the database. None does today. Say so in the hook's documentation and in `enqueuePersist`'s comment.
- **The existing test "a list write that fails is made again at the next schema event"** expects the statement to succeed while the write of the stale-view list fails. The statement must now reject, because an app that exits at that point would serve old rows. Change the test to expect the rejection, and keep its assertion that the next event writes the list again.
- **Several statements in one `exec`, and `apply schema`.** The mutex is held for the whole call, so the wait happens once at the end. A crash in the middle is `bug-store-change-cut-short-is-trusted-at-reopen`.
- **An iterator the caller stops early.** The wait must run on that path as well, so put it in the `finally` before the mutex is released. By inspection.
- **Schema changes inside an explicit transaction.** Catalog writes are not part of the transaction today, and this does not change that.
- **`rehydrateCatalog`** waits on the queue itself and holds no mutex while it does. Refills added by `bug-reopen-drops-declared-rules-of-maintained-tables` take the mutex, but not from inside a queue task.
- **Two databases sharing one module.** The hook waits for the whole queue and may report a failure caused by the other database. Accepted: the failure is real and must not be lost.
- **A module without the hook** behaves as today.

## Tests

- In the store package, with a provider whose catalog `put` is delayed: after `create view` returns, a second module opened on the same storage sees the view.
- The changed test above covers the failure path.

## TODO

- Add the hook, its forward in `IsolationModule` and its policy entry.
- Call it at the end of a statement and in `tearDown`.
- Remember and report a failed write in `StoreModuleBase`.
- Close properly in quoomb-cli and quoomb-web.
- Add the test and change the existing one.
- Update the comment on `assertCatalogObjectPersistable`, the store README's paragraph on catalog-only changes, the two plugin READMEs, `docs/view-persistence.md` and the hook list in `docs/module-authoring-schema-changes.md`.
