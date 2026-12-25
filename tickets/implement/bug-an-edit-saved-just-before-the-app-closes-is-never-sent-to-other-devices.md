---
description: A person saves a change and closes the app or the tab at once. The change is on their device for good, but the sync layer had not yet noted that it has to be sent, and nothing looks for it at the next start. The other devices never get it, and nobody is told.
prereq: bug-a-commit-never-returns-when-browser-storage-is-full
architecture: docs/sync-transactions.md
files:
  - packages/quereus-sync/src/sync/sync-manager-impl.ts   # `create` (403), `enqueueTransactionCommit` (893), `whenCommitsSettled` (945), `handleTransactionCommit` (981), `recordCommitBatch` (1020), `filterCapturableDataEvents` (1192)
  - packages/quereus-sync/src/sync/manager.ts   # the `SyncManager` interface (30)
  - packages/quereus-sync/src/metadata/pending-capture.ts   # new
  - packages/quereus-sync/src/sync/recover-pending-captures.ts   # new
  - packages/quereus-sync/src/metadata/table-identity.ts   # generations, for the end of a recovery
  - packages/quereus/src/core/database-transaction.ts   # `commitTransaction` (429-499)
  - packages/quereus/src/core/database.ts   # the new hook
  - packages/quereus/src/core/database-events.ts   # keys and schema events of the open transaction
  - packages/quoomb-web/src/worker/quereus.worker.ts   # `close` (1009-1060)
  - packages/quereus-sync-client/test/sync-client.spec.ts   # `MockSyncManager` (122) needs the new method
  - docs/sync-transactions.md, docs/sync.md, docs/usage-events.md, docs/stability.md, docs/.stability.json, packages/quereus-sync/README.md
repro: shown by a run on the v6.4.0 source; the cause was read there.
severity: data-loss
likelihood: normal-use
difficulty: hard
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

1. `update tasks set title = 'new' where id = 1` commits. The row is in storage.
2. The engine then hands the changes to the sync manager, which queues the recording and returns. The recording reads the old records, moves the clock and writes a batch.
3. The tab closes before that batch is written.
4. At the next start the table says `'new'` and the sync records say nothing. `getChangesSince` never returns the edit. A later edit of the same cell by another device overwrites it here without a conflict.

The window is a few milliseconds after one commit. It is longer after a large one, or when several commits are queued.

The web worker makes it worse. Its `close()` closes the metadata store first, without waiting for the queue, so an orderly close loses the edit as well.

# Expected

A change that is committed on a device reaches the other devices, whatever moment the app stops at.

# Direction

Two steps. The first can land alone.

## 1. Wait at an orderly close

- `whenCommitsSettled()` becomes part of the `SyncManager` interface. Its comment calls it a hook for tests today.
- `close()` in the web worker takes no new statements, awaits `whenCommitsSettled()`, then closes the metadata store, then the database. The order matters: recording reads the table definitions, and closing the database clears the catalog.
- The README and `docs/sync.md` tell every host to do the same.

## 2. A durable note before the commit

**Hook.** `db.onBeforeTransactionCommit(listener)` runs after the assertions and the deferred constraints and before the first connection commits, and is awaited. It receives the keys of the changed rows, with a mark on rows that came from `ingestExternalRowChanges`, and the schema events. A listener that throws makes the commit fail. It may return a function, which the engine calls with the outcome: committed or not.

**Note.** For a transaction with local changes the sync manager writes one record `pc:<sequence>` with those keys and events, synced to disk. The batch that records the commit deletes it. So at every moment the change is either noted or recorded.

**Recovery.** When a sync manager opens, before it takes the first commit, it reads the notes that are left. For each key it compares the live row with the sync records:

| Live row | Records | Recorded now |
|---|---|---|
| exists | none | an insert |
| exists | other values | an update of the cells that differ |
| missing | a row without a tombstone | a delete |
| equal | equal | nothing, the transaction never landed |

A schema event is recorded only when the catalog shows its effect. Recording and deleting the note are one batch.

Four rules that are easy to get wrong:

- **A row whose table is not in the catalog must not take its note with it.** `filterCapturableDataEvents` skips such rows. When a database closes with recordings still queued, the catalog is already empty, all rows are skipped, and deleting the note then would lose the edit it was written for. Rows skipped as `outside the basis` are written back into the note, in the same batch.
- **Such a note needs an end.** Insert into a table in one transaction and drop it in the next: the rows never find their table. The note keeps the table's generation (`metadata/table-identity.ts`), and recovery discards the rows of a retired generation.
- **A failed commit keeps its note** when connections were open. A commit over several storage modules can fail after one of them has committed (`commitTransaction` says so). The next commit takes a new sequence number and never writes over an old note. If nothing landed, recovery finds everything equal.
- **A successful commit without recorded changes** deletes its note as soon as it learns the outcome.

The catalog must be loaded before the sync manager is created. The web worker does that already; the README has to say it.

# Edge cases

- A relay without a transaction source writes no notes.
- A commit in memory tables only, or with rows from sync only, writes no note.
- A bulk load of 100,000 rows makes one large note. Split it over several keys of one sequence number if it passes a few megabytes.
- `alter table` can write its rows before the transaction ends. The note comes with the commit, so an interrupted `alter` is not covered. A changed primary key is the hard case, because the records are still filed under the old key; recovery leaves such a table alone and logs it.

# What a recovered change cannot know

- **Its time.** It gets a new timestamp at the next start. If another device edited the same cell between the loss and the start, the recovered edit wins although it is older. The records can keep an origin time beside the filing position, but the note would then need the clock before the commit. Considered and left out.
- **The old row of a delete.** The change event of a recovered delete has no old values.

# Formats

- One new kind of record in the local sync metadata, `pc:`. An older version ignores it, and the metadata version stays the same. Messages between devices do not change.
- One more synced write for each local commit. Measure a loop of single inserts before and after on IndexedDB and LevelDB, and put the numbers into the pull request.
- No query result changes, so `BUILTIN_SEMANTICS_EDITION` does not rise.
- `onBeforeTransactionCommit` and `whenCommitsSettled` are new public API: `docs/stability.md` and `docs/.stability.json`.

# Tests

`packages/quereus-sync/test/sync/pending-capture.spec.ts` (new). "Interrupted" is a metadata store whose batch write never returns, reopened over the same data.

- Interrupted after an update, an insert, a delete, a new table with rows, a renamed table: after the reopen `getChangesSince` returns exactly that change. The update case comes first and fails today.
- `db.close()` with a recording still queued, then a reopen: the change is there. It fails without the first rule.
- The commit fails in the second of two modules: the change of the first is recorded after a reopen, that of the second is not.
- Insert, drop the table, interrupt: after the reopen no note is left.
- No note is left after an ordinary commit, a rollback, and a commit of rows from sync.
- A note without effect (the process stops between the note and the commit) records nothing.
- The web worker's `close()` right after a write, then a reopen: the change is there.

`packages/quereus/test/database-events.spec.ts`: the hook runs before any connection commits, gets the keys, can refuse the commit, and learns the outcome.

# Reproduction

`dir` is a new, empty folder. `packages/sync-coordinator` depends on all four packages.

```js
import { Database } from '@quereus/quereus';
import { StoreEventEmitter, StoreModule } from '@quereus/store';
import { LevelDBProvider, LevelDBStore } from '@quereus/plugin-leveldb';
import { createStoreAdapter, createSyncModule, generateSiteId } from '@quereus/sync';

async function open() {
	const db = new Database();
	const provider = new LevelDBProvider({ basePath: `${dir}/data` });
	const events = new StoreEventEmitter();
	const storeModule = new StoreModule(provider, events);
	db.registerModule('store', storeModule);
	const kv = await LevelDBStore.open({ path: `${dir}/sync_meta` });
	await storeModule.rehydrateCatalog(db);
	const { syncManager } = await createSyncModule(kv, {
		transactionSource: db,
		applyToStore: createStoreAdapter({ db, storeModule, events }),
		getTableSchema: (s, t) => db.schemaManager.getTable(s, t),
		keyNormalizerResolver: db.getKeyNormalizerResolver(),
	});
	// the order of `close()` in the web worker
	return { db, syncManager, close: async () => { await kv.close(); await db.close(); await provider.closeAll(); } };
}

let s = await open();
await s.db.exec('create table tasks (id integer primary key, title text) using store');
await s.db.exec("insert into tasks values (1, 'old')");
await s.syncManager.whenCommitsSettled();
await s.close();

s = await open();
await s.db.exec("update tasks set title = 'new' where id = 1");  // committed
await s.close();                                                  // or process.kill(process.pid, 'SIGKILL')

s = await open();
for await (const r of s.db.eval('select title from tasks')) console.log(r.title);
const sets = await s.syncManager.getChangesToPush(generateSiteId());
console.log(sets.flatMap(cs => cs.changes).filter(c => c.column === 'title').map(c => c.value));
// today: new, ['old']
// expected: new, ['new'], as with `await s.syncManager.whenCommitsSettled()` before the second close
```
