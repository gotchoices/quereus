# @quereus/plugin-indexeddb

> **Stability: Beta** — complete and tested, but the surface is still being shaped; a
> breaking change may land in a minor release. It rides `@quereus/store`'s on-disk key
> encoding, which is not frozen. See [Stability Tiers](../../docs/stability.md#tiers).

IndexedDB storage plugin for Quereus. Provides persistent storage for browser environments using the [`@quereus/store`](../quereus-store/) module.

## Features

- **Browser-native**: Uses IndexedDB for reliable persistent storage
- **Transaction isolation**: Read-committed + read-your-own-writes by default (no write-write conflict detection; not snapshot isolation)
- **Read cache**: In-memory LRU cache reduces redundant IDB transactions (enabled by default)
- **Several tabs on one database**: a transaction builds on what other tabs have saved, and a tab that only reads sees their changes shortly after — [details and limits](#several-tabs-on-one-database)
- **Async iteration**: Range queries paged 256 entries at a time — a forward page costs one
  `getAllKeys` + `getAll` pair, reverse steps a cursor (see [store docs](../../docs/store.md#key-interfaces))

## Installation

```bash
npm install @quereus/plugin-indexeddb @quereus/store @quereus/isolation
```

## Quick Start

### With registerPlugin (Recommended)

```typescript
import { Database, registerPlugin } from '@quereus/quereus';
import indexeddbPlugin from '@quereus/plugin-indexeddb/plugin';

const db = new Database();
await registerPlugin(db, indexeddbPlugin, { prefix: 'myapp' });

await db.exec(`create table users (id integer primary key, name text) using store`);

// Full transaction isolation enabled by default
await db.exec('BEGIN');
await db.exec(`INSERT INTO users VALUES (1, 'Alice')`);
const user = await db.get('SELECT * FROM users WHERE id = 1'); // Sees uncommitted insert
await db.exec('COMMIT');
```

### Disabling Isolation

If you need maximum performance and don't require read-your-own-writes within transactions:

```typescript
await registerPlugin(db, indexeddbPlugin, { 
	prefix: 'myapp',
	isolation: false  // Disable isolation layer
});
```

### Direct Usage with Provider

```typescript
import { Database } from '@quereus/quereus';
import { createIndexedDBProvider } from '@quereus/plugin-indexeddb';
import { createIsolatedStoreModule } from '@quereus/store';

const db = new Database();
const provider = createIndexedDBProvider({ prefix: 'myapp' });

// With isolation (recommended)
const storeModule = createIsolatedStoreModule({ provider });
db.registerModule('store', storeModule);

await db.exec(`create table users (id integer primary key, name text) using store`);

await db.close();
await storeModule.closeAll(); // closes the provider too
```

Close with `storeModule.closeAll()` rather than `provider.closeAll()`. Every schema change is saved by the time its statement returns, so neither ending loses one. The module's `closeAll()` also saves row counts still waiting to be written and leaves a clean-shutdown record. On a storage provider without an atomic commit, the next open recomputes every materialized view unless it finds that record; this provider commits atomically and does not need it for that.

## API

### IndexedDBStore

Low-level KVStore implementation:

```typescript
import { IndexedDBStore } from '@quereus/plugin-indexeddb';

const store = await IndexedDBStore.open({ path: 'myapp_main_users' });

await store.put(key, value);
const data = await store.get(key);
await store.delete(key);

// Range iteration
for await (const { key, value } of store.iterate({ gte: startKey, lt: endKey })) {
  console.log(key, value);
}

await store.close();
```

### IndexedDBProvider

Factory for managing multiple stores:

```typescript
import { createIndexedDBProvider } from '@quereus/plugin-indexeddb';

const provider = createIndexedDBProvider({ prefix: 'myapp' });

const userStore = await provider.getStore('main', 'users');
const catalogStore = await provider.getCatalogStore();

await provider.closeAll(); // with a store module, call its closeAll() instead
```

### CrossTabSync

Lets the application react to data changes made in another tab, to refresh a view for instance. It is optional and nothing creates it for you. Reading and writing correctly across tabs does not depend on it (see [below](#several-tabs-on-one-database)).

```typescript
import { CrossTabSync, createIndexedDBProvider } from '@quereus/plugin-indexeddb';
import { StoreEventEmitter, StoreModule } from '@quereus/store';

const events = new StoreEventEmitter();
const provider = createIndexedDBProvider({ databaseName: 'myapp' });
db.registerModule('store', new StoreModule(provider, events));

// Every tab does this, with the same database name.
const sync = new CrossTabSync('myapp', events, provider);
sync.start(); // from now on, local changes are sent and other tabs' changes are emitted

events.onDataChange((event) => {
  // Fires for local changes too; those of another tab carry `remote: true`.
  refreshUI(event.tableName);
});

sync.stop();
```

Pass `provider` if a listener queries the database: the changed table's read cache is then dropped before the event is emitted.

## Several tabs on one database

Tabs of one origin share the database, but each has its own read caches. The provider keeps them right without any setup:

- **Every transaction starts with empty caches**, explicit or implicit. A transaction that begins after another tab has committed therefore reads what that tab stored, and an `update` does not write old values back. Within the transaction the caches work as usual. The price is that each transaction reads its first copy of a row from IndexedDB; that cost has not been measured.
- **Every committed write tells the other tabs which stores it changed**, over a `BroadcastChannel`, and they drop what they had cached of them. A tab that only reads, outside a transaction, sees the change once the message arrives.

Where `BroadcastChannel` does not exist, nothing is cached.

What this does not cover:

- **Transactions that overlap in time.** If two tabs both have a transaction open on the same row, the later commit wins without an error, and index entries of the earlier one can be left behind. Keep such work in one tab, or guard it with a [Web Lock](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API).
- **A schema change made in another tab.** The other tabs keep the schema they loaded until they are reloaded.
- **A tab still running a version from before this.** It neither sends nor hears these messages, and can still write old values back.

## Configuration

### Plugin Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `databaseName` | string | `'quereus'` | Name for the unified IndexedDB database |
| `moduleName` | string | `'store'` | Name to register the virtual table module under |
| `cache` | CacheOptions | `{ enabled: true, maxEntries: 1000 }` | Read cache configuration (see below) |

### Cache Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `maxEntries` | number | `1000` | Maximum cached entries per store |
| `maxBytes` | number | — | Maximum cached bytes per store (unlimited if omitted) |
| `enabled` | boolean | `true` | Set `false` to disable caching entirely. Without `BroadcastChannel` nothing is cached whatever this says |

### IndexedDBProvider Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `databaseName` | string | `'quereus'` | Name for the unified IndexedDB database |
| `cache` | CacheOptions | — | Read cache configuration |

## Query planning: this backend declares itself expensive for random reads

Every point read here is a separate request across the browser's IPC boundary, while a full
scan pages 256 entries per request — so a random row read costs roughly **3×** a sequentially
scanned row on this backend, and one key of a multi-key lookup costs about **5×**. This
provider declares those numbers (`costProfile`), and the store module's query planner prices
its access paths with them instead of assuming a disk-backed store's ratios. The numbers come
from the browser benchmark below; the derivation is in the comment on `IndexedDBProvider`.

What changes in practice: a key-set lookup (`where col in (select …)`) stops being rewritten
into a seek on small tables, where seeking N keys costs more than reading the whole table —
roughly under ten rows, versus effectively never on a disk-backed backend. Index seeks are
still chosen for the shapes that benefit; a cost profile only changes which plan runs, never
what it returns. See [`@quereus/store`'s README](../quereus-store/README.md) § Backend cost
profile for the two knobs and their unit.

One caveat worth knowing: this provider wraps every store in a read cache by default, and the
benchmark measured raw IndexedDB. The cache is cold at the start of each transaction; once warm
it makes point reads much cheaper than the declared 3×, but a cost profile is a static
declaration and cannot express a hit rate, so the cold-path number is what the planner sees.

## Benchmark

[`bench/`](./bench/) holds a manual browser benchmark (not part of `yarn test`) that prices how
a secondary-index lookup resolves its rows: the current one-`get()`-per-row path against an
engine-maintained `IDBIndex` that returns whole records per request. Measured numbers and how
to reproduce them are in [`bench/README.md`](./bench/README.md).

## Related Packages

- [`@quereus/store`](../quereus-store/) - Core storage module (StoreModule, StoreTable)
- [`@quereus/plugin-leveldb`](../quereus-plugin-leveldb/) - LevelDB plugin for Node.js

## License

MIT

