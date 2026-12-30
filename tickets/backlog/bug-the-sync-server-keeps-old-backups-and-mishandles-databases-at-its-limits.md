---
description: The sync server never deletes old backups, and beyond 1,000 of them it restores from an old one. It can delete a database that a client is just opening again, and at its limit of open databases it refuses one of two clients that connect at once.
architecture: docs/sync-coordinator.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: data-loss
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# The sync server keeps old backups for ever and mishandles databases at its limits

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Old backups are never deleted. ~~Beyond 1,000 of them a restore takes an old one.~~ | Running the server for long. | small |
| ~~The server can delete a database that a client is just opening again.~~ | A short time window. | small |
| ~~At the limit of open databases, one of two clients that connect at once is refused. A second try works.~~ | A server at its limit. | small |

The parts struck out were fixed on 2026-12-30 by `bug-the-sync-server-deletes-its-copy-although-an-upload-failed`, with tests. What is left is that `maxRetained` is read nowhere.

**Where to look:** packages/sync-coordinator/src/service (s3-snapshot-store.ts: a listing returns at most 1,000 names a page; store-manager.ts). This names the area; the cause was not traced here.

**Beside it:** `implement/bug-the-sync-server-deletes-its-copy-although-an-upload-failed`, `implement/bug-after-a-failed-restore-the-sync-server-opens-an-empty-database-as-complete`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

These need no SQL: they drive `packages/sync-coordinator/src/service` directly. `site(n)` is `new Uint8Array(16).fill(n)`, and one edit is:

```js
let n = 0;
const edit = (table, column, pk, value) => {
	const hlc = { wallTime: BigInt(Date.now()), counter: ++n, siteId: site(7), opSeq: 0 };
	return { siteId: site(7), transactionId: `t${n}`, hlc, schemaMigrations: [],
		changes: [{ type: 'column', schema: 'main', table, pk: [pk], column, value, hlc }] };
};
```

**Old backups are never deleted**

```js
const service = new CoordinatorService({
	config: { ...DEFAULT_CONFIG, dataDir },
	s3Config: { bucket: 'fake', region: 'x', credentials: { accessKeyId: 'x', secretAccessKey: 'x' } },
	snapshotConfig: { intervalMs: 0 },
});
service.s3SnapshotStore.client = service.s3BatchStore.client = s3;
// s3.send(command) keeps objects in a Map and, like S3, lists at most 1,000 keys a page (IsTruncated, NextContinuationToken)
for (let i = 1; i <= 1010; i++) {
	await service.applyChanges('demo', { siteId: site(7) }, [edit('t', 'v', 1, i)]);
	while (service.s3SnapshotStore.getState('demo').snapshotInProgress) await new Promise(r => setTimeout(r, 1));
	await new Promise(r => setTimeout(r, 2));
}
// today: 1,010 snapshots and no delete call; after the local folder is evicted, the restore reads snapshot 1,000 and replays 10 batches
// expected: 5 snapshots (the default maxRetained), and a restore from the newest
```

**A database that a client is just opening again is deleted**

```js
let answer;
const m = new StoreManager({
	dataDir, maxOpenStores: 10, idleTimeoutMs: 30, cleanupIntervalMs: 20, diskEvictionIdleMs: 60,
	onEvictStore: () => new Promise(r => { answer = r; }),
});
m.start();
await (await m.acquire('x')).syncManager.applyChanges([edit('users', 'name', 1, 'before')]);
m.release('x');
while (!answer) await new Promise(r => setTimeout(r, 5));  // closed and idle, the check is waiting
const e = await m.acquire('x');                             // a client opens it again
answer(true);
await new Promise(r => setTimeout(r, 100));
await e.syncManager.applyChanges([edit('users', 'name', 2, 'acknowledged')]);
// today: the folder is gone although the store is open, the write still reports 1 applied, and the next open is new and empty
// expected: the folder stays, and the next open reads both rows
```

**Two clients that connect at once at the limit**

```js
const m = new StoreManager({ dataDir, maxOpenStores: 1, idleTimeoutMs: 1e9 });
await m.acquire('idle');
m.release('idle');
await Promise.allSettled([m.acquire('x'), m.acquire('x')]);
// today: one is rejected with LEVEL_DATABASE_NOT_OPEN (cause LEVEL_LOCKED), in 10 of 10 runs
// expected: both get the same entry
```
