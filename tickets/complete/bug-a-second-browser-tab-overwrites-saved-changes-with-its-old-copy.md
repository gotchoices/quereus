----
description: Two browser tabs on the same IndexedDB database no longer write old values over each other's saved changes, and a tab that only reads now sees another tab's changes shortly after they are saved.
architecture: docs/store.md
files:
  - packages/quereus-store/src/common/read-cache-connection.ts   # new
  - packages/quereus-store/src/common/store-module.ts   # `onRegister`, `dropReadCachesPerTransaction`, `getTableForExternalWrite`
  - packages/quereus-store/src/common/kv-store.ts   # `KVStoreProvider.invalidateAllCaches`
  - packages/quereus-store/src/common/cached-kv-store.ts   # `invalidations`, `keepRead`, `keepWrite`
  - packages/quereus-plugin-indexeddb/src/store-change-channel.ts   # new
  - packages/quereus-plugin-indexeddb/src/provider.ts
  - packages/quereus-plugin-indexeddb/src/store.ts   # `onWritten`
  - packages/quereus-plugin-indexeddb/src/broadcast.ts   # comments only
  - packages/quereus-plugin-indexeddb/test/cross-tab-cache.spec.ts   # new
  - packages/quereus-plugin-indexeddb/test/cache.spec.ts
  - packages/quereus-store/test/read-cache-drop.spec.ts   # new
  - packages/quereus-plugin-indexeddb/README.md
  - packages/quereus-store/README.md
  - docs/store.md
  - docs/module-capabilities.md
difficulty: medium
----

# What was wrong

Each tab reads its IndexedDB stores through an in-memory cache that did not learn of another tab's writes. An `update` built its new row from the remembered one and wrote the other tab's old values back. An `insert` could overwrite a key remembered as free.

# What was built

The ticket's direction was followed; nothing in it had to be changed.

- **Every transaction starts with empty caches.** `StoreModule.onRegister` registers a `ReadCacheConnection` whose `begin` calls the new optional `KVStoreProvider.invalidateAllCaches()`. A provider without that method (LevelDB, SQLite, in-memory) gets no extra connection. One connection per module, so registering a module under two names still drops once. `getTableForExternalWrite` drops too, since it runs outside a transaction.
- **Committed writes are reported to other tabs.** `StoreChangeChannel` posts the changed store names on `quereus-store-changes:<database>`. Reported: `put`, `delete` and `batch()` on a store handle, the atomic batch, dropping a table or an index, and a rename (old and new names). It reports even when this tab does not cache, because the others may. The catalog and stats stores are never cached and are not reported when written on their own.
- **No `BroadcastChannel`, no cache.**
- **An operation overtaken by an invalidation is not kept.** This covers reads, as the ticket asked, and also `put` and `delete`: another tab's write can follow ours before we hear that ours completed.
- **One store, one handle** for two simultaneous first uses.
- `CrossTabSync` behaves as before. The README described an interface it never had; that section now shows the real one.

# How to check it

The four steps from the original ticket: tab A creates `tasks` with the row (1, 0, 0); tab B selects it; A runs `update tasks set a = 1`; B runs `update tasks set b = 1`. Stored must be (1, 1, 1).

**Real tabs.** Run on 2026-12-29 in Edge 159, headless, two pages of one browser context driven by Playwright, on the bare store module and behind the isolation wrapper. This was a script, not a person at two windows; the script was not kept. As a control it also ran with both parts of the fix switched off.

| | fix off | fix on |
|---|---|---|
| B's update after A set `a` | A's change lost, (1, 0, 1) | both kept, (1, 2, 1) (A had updated twice) |
| B, only reading, sees A's change | never (3 s limit) | after 6 to 9 ms |

The insert conflict was reported in both columns, because B's update just before it had already emptied that cache. For inserts, only the automated test tells the two apart.

# Tests

`cross-tab-cache.spec.ts` uses a stand-in for `BroadcastChannel` that holds messages back until told to deliver, except where noted:

- An update keeps what the other tab saved, with no message delivered; bare and isolated. Failed before the change with (1, 0, 1).
- An insert of a key the other tab has just used reports the conflict; bare and isolated. Failed before.
- A tab that only reads sees the change, over the real `BroadcastChannel`.
- A message drops the named store and leaves another store's cache alone.
- Each way of writing named above is reported, with this tab's cache on and off; a rolled back transaction reports nothing.
- Nothing is cached without `BroadcastChannel`.

`cache.spec.ts`:

- `get`, `getMany`, `has`, `put` and `delete` overtaken by an invalidation do not leave their outcome in the cache. All five failed before.
- Two simultaneous first uses return one handle.

`read-cache-drop.spec.ts`, bare and isolated, with the module registered under two names:

- One drop for an implicit transaction, and one for an explicit transaction of several statements.
- None for a read outside a transaction.
- One for an external write.

Results: every workspace's tests pass except those of `quereus-vscode`, `sample-plugins` and `tools/planviz`, which were not run. That includes the engine (11533), the store-mode logic tests (11526), store (2158), IndexedDB plugin (195), isolation (491) and sync (879). `tsc -b tsconfig.build.json`, `yarn docs:check` and the type checks of store, IndexedDB plugin and quoomb-web pass. The bundled app builds were not run; `yarn lint` was run in review.

A process with a provider left open ends by itself (checked with a small Node script; the channel is `unref`ed).

# Known gaps

- **Overlapping transactions** are not covered: on one row the later commit wins, and index entries of the earlier one can be left behind. Documented in the plugin README and `docs/store.md`. Nor is a schema change made in another tab.
- **The cost of cold caches was not measured.** Each transaction reads its first copy of a row from IndexedDB again. A workload of many small autocommit writes with foreign key checks would show it most. Recorded as a `NOTE:` on `StoreModule.dropReadCachesPerTransaction`.
- **A tab killed between its commit and its message** leaves a reading tab with old rows until that tab's next transaction or the next write to the store. Writes stay right. Recorded as a `NOTE:` on `StoreChangeChannel`.
- `docs/store.md` is 167 words under the size cap that `yarn docs:check` enforces, so the detail is in the plugin README.

# Filed on the way

- `debt-indexeddb-plugin-tests-spend-a-minute-loading`: this package's tests take over a minute to load, because of a setting older than this change. For a quick run, set `TS_NODE_COMPILER_OPTIONS='{"allowJs":false}'`.
- `bug-the-indexeddb-plugins-prefix-setting-does-nothing`: the documented `prefix` option is ignored. The examples in the README that use it were left as they are.

# Review findings

No defect was found. One code comment was added; no test was added or cut.

**Checked, by reading**

- *The drop comes before the first read.* `Database._executeSingleStatement` and `Statement.beginWriteTransaction` open the implicit transaction before anything of a writing statement is evaluated. DDL emitters, view refreshes and the external-change pipeline open theirs too. The sync adapter resolves each table through `getTableForExternalWrite` before it reads a before-image.
- *The extra connection disturbs nothing.* `registerConnection` does put it in the registry before its first `await`. Every other user of `getAllConnections` filters by class or by table name, and `(store read cache).` matches no table lookup. It follows the connection contract in `vtab/connection.ts`, and the isolation wrapper forwards `onRegister`.
- *Every way of writing a cached store is reported*: the handle's `put`, `delete` and `batch()`, the atomic batch, store deletion and rename. The exported `MultiStoreWriteBatch` bypasses the caches when used directly, as it always has; its one use in the packages is inside the atomic batch, which reports.
- *Overtaken operations.* The counter is noted before each await on the underlying store in all five operations.
- *Cleanup.* `closeAll` closes the channel. A provider cannot be used again after that, because its database manager is closed.
- *Documentation.* The changed sections of both READMEs, `docs/store.md` and `docs/module-capabilities.md` match the code. The IndexedDB backend sections of `docs/store.md` further down are out of date, which `debt-store-docs-indexeddb-section-stale` already covers.

**Checked, by running**

- A throwaway script (not kept) ran two tabs over `fake-indexeddb` with no message ever delivered, bare and isolated, with the per-transaction drop on and off. It tried forms the new tests do not: upsert, `update … returning` through `eval`, a prepared statement, an explicit transaction that reads first, and an update found through a unique column. With the drop on, all kept the other tab's value and the unique index agreed with the row. With it off, all but the last lost the value and left the index without an entry for the row; the last passes either way.
- Tests pass: engine 11533, store 2158, IndexedDB plugin 195, isolation 491, sync 879. `tsc -b tsconfig.build.json`, `yarn lint`, `yarn docs:check` and the type checks of store, IndexedDB plugin and quoomb-web pass.
- Not run again: the store-mode logic tests, whose LevelDB provider gets no extra connection, the remaining workspaces, and the real-browser check.

**Findings**

- *Minor, fixed*: none needed fixing.
- *Major, filed*: none. The two tickets under "Filed on the way" are from the implement stage.
- *Tripwire*: the unmeasured cost of cold caches was recorded only in the README. Now also a `NOTE:` on `StoreModule.dropReadCachesPerTransaction`, with what to do if it shows.
- *Tests*: each pins the reported bug, a stated part of the provider contract, or a defect fixed on the way, so none was cut. The script's extra forms go through the same start of transaction as the tested ones, so none was added.
