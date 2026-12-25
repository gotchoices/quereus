---
description: Two browser tabs that use the same IndexedDB database do not see each other's saved changes once a row was read. The next update in the second tab writes the old values back, so the first tab's change is gone. There is no error.
architecture: docs/store.md
files:
  - packages/quereus-plugin-indexeddb/src/provider.ts   # `getOrCreateStore` (394-411) puts every store behind a cache; `invalidateAllCaches` (376); the atomic batch (428 on)
  - packages/quereus-plugin-indexeddb/src/broadcast.ts   # `CrossTabSync` (28), which nothing creates
  - packages/quereus-store/src/common/cached-kv-store.ts   # `CachedKVStore` (54), `invalidateAll` (217)
  - packages/quereus-store/src/common/kv-store.ts   # `KVStoreProvider`
  - packages/quereus-store/src/common/store-module.ts   # `onRegister` (302)
  - packages/quereus-store/src/common/store-connection.ts
  - packages/quereus-plugin-indexeddb/README.md
  - packages/quereus-store/README.md
repro: run against the v6.4.0 source with two databases over one simulated IndexedDB. Not run in real browser tabs.
severity: data-loss
likelihood: common
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

Two tabs open the same database with `@quereus/plugin-indexeddb` and its default options.

1. Tab A creates `tasks (id integer primary key, a integer, b integer)` with the row (1, 0, 0).
2. Tab B runs `select * from tasks where id = 1`.
3. Tab A runs `update tasks set a = 1 where id = 1`.
4. Tab B runs `update tasks set b = 1 where id = 1`.

Stored afterwards is (1, 0, 1). It should be (1, 1, 1). In the same way, an insert in tab B can overwrite a row whose key tab A has just used, because tab B still remembers that the key was free.

The two transactions do not overlap: each one ends before the next begins.

# Why

`IndexedDBProvider` puts every store behind a `CachedKVStore`. That cache keeps rows, and also keys that were not found, and is right only as long as it sees every write. IndexedDB is shared by all tabs, and the cache is not. The key lookup of an update or an insert's conflict check reads the cache, and the row that is written is built from what it returned.

`CrossTabSync` was meant to drop the caches when another tab writes. Nothing creates it, and the documentation does not say that the application must. It would not be enough either: a message can arrive after the other tab's next statement has begun.

# Expected

A transaction that begins after another tab has committed reads what that tab stored. A tab that only reads sees another tab's changes shortly after they are saved.

# Direction

Two parts. The first one makes writes right; the second keeps reading tabs fresh.

- **Start each transaction with empty caches.** `StoreModule.onRegister` registers a small extra connection (`ReadCacheConnection`) whose `begin` calls a new optional `KVStoreProvider.invalidateAllCaches()`. The engine begins a transaction on every registered connection before a writing statement reads its first row, implicit transactions included, so this happens once per transaction. A connection that a table registers with its first write would be too late: an update has read its row by then. Within the transaction the caches work as they do now, so joins and foreign key checks keep them. The isolation wrapper passes `onRegister` on. `getTableForExternalWrite`, which writes outside a transaction, clears them too.
- **Tell the other tabs.** A new `store-change-channel.ts` in the IndexedDB plugin sends the names of the stores that a committed write changed over a `BroadcastChannel` named after the database. The provider owns it, so an application has nothing to set up. A tab that receives a name drops that store's cache. Every way of writing has to report: single writes, a store's own batch, the atomic batch over several stores, and dropping or renaming a store.
- **Without `BroadcastChannel`** the provider does not cache at all.
- **A read in progress must not restore an old value.** `CachedKVStore` gets a counter that rises with each invalidation. A read that started before the last one returns its value and does not keep it.
- **One store, one handle.** Two simultaneous first uses of a store each create a cache today, and only the later one is in the provider's map, so no invalidation reaches the other. After opening, look in the map again and return the handle that is already there.
- `CrossTabSync` keeps its other job, passing data-change events to the application. Correct its comment, both READMEs and `docs/store.md`.

Considered and not taken:

- **A Web Lock around each write transaction.** It would also solve overlapping transactions, but a tab left inside `begin` would block every other tab.
- **No cache by default.** Correct, but every key lookup in a join or a foreign key check becomes an IndexedDB request.

# What changes for existing data

The stored format does not change. Values that were already overwritten cannot be recovered. There is a new message between tabs. A tab that still runs an older version neither sends nor reads it: it keeps the fault, and a new tab that only reads does not hear of its writes. A new tab that writes is right in both cases, because of the first part. The caches are cold at the start of each transaction, and that cost has not been measured.

No result of a query changes for the same stored rows, so `BUILTIN_SEMANTICS_EDITION` need not rise.

# Not covered

- **Transactions that overlap.** If two tabs both have a transaction open on the same row, the later commit wins, and index entries of the earlier one can be left behind. That needs a lock or a check at commit. State it in the documentation.
- A schema change made in another tab.

# Tests

- `quereus-plugin-indexeddb/test/cross-tab-cache.spec.ts` (new), two databases over one IndexedDB:
  - the four steps above, with the messages between the tabs held back (fails today);
  - an insert of a key that the other tab has just used reports the conflict (fails today);
  - a tab that only reads sees the change after the message (fails today);
  - each way of writing named above sends a message, and a rolled back transaction sends none;
  - without `BroadcastChannel` nothing is cached.
- `quereus-plugin-indexeddb/test/cache.spec.ts`: a read that is under way during an invalidation does not fill the cache; two simultaneous opens return the same handle.
- `quereus-store/test/read-cache-drop.spec.ts` (new): the caches are dropped exactly once for each transaction, explicit or implicit, also behind the isolation wrapper, and not again for each table read.
- Node keeps a process alive while a `BroadcastChannel` is open. Call `unref` on it where that exists, close it with the provider, and check that the test run ends.
- Once by hand in two real browser tabs, since the test "tabs" share one connection manager.

# Reproduction as a script

The four steps above in Node. Each "tab" is a database with its own `IndexedDBProvider`, and so its own cache, over one simulated IndexedDB.

```js
import 'fake-indexeddb/auto';
import { Database } from '@quereus/quereus';
import { StoreEventEmitter, StoreModule } from '@quereus/store';
import { IndexedDBProvider } from '@quereus/plugin-indexeddb';

async function openTab() {
	const db = new Database();
	const store = new StoreModule(new IndexedDBProvider({ databaseName: 'tabs' }), new StoreEventEmitter());
	db.registerModule('store', store);
	await store.rehydrateCatalog(db);
	return db;
}
const row = async db => { for await (const r of db.eval('select * from tasks where id = 1')) return r; };

const A = await openTab();
await A.exec('create table tasks (id integer primary key, a integer, b integer) using store');
await A.exec('insert into tasks values (1, 0, 0)');
const B = await openTab();
await row(B);
await A.exec('update tasks set a = 1 where id = 1');
console.log(await row(B));
await B.exec('update tasks set b = 1 where id = 1');
console.log(await row(await openTab()));  // a third tab reads what is stored
// today: (1, 0, 0), then (1, 0, 1)
// expected: (1, 1, 0), then (1, 1, 1), as with `cache: { enabled: false }` in the provider's options
```
