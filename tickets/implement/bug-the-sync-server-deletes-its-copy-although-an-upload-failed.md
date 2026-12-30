---
description: The sync server confirms a device's edits and then copies them to cloud storage in the background. If that copy fails, the server only logs it. An hour after the last use it deletes its local copy all the same, because some older backup exists. The edits are then gone from the server, and the device does not send them again.
prereq: bug-after-a-failed-restore-the-sync-server-opens-an-empty-database-as-complete
architecture: docs/sync-coordinator.md
files:
  - packages/sync-coordinator/src/service/coordinator-service.ts   # `onEvictStore` (127-135), the upload after an apply (430-452), `restoreFromS3` (738), `createSnapshot` (790)
  - packages/sync-coordinator/src/service/s3-coverage.ts   # new
  - packages/sync-coordinator/src/service/s3-snapshot-store.ts   # `createSnapshot` (179), `downloadLatestSnapshot` (289-308)
  - packages/sync-coordinator/src/service/s3-batch-store.ts   # `listBatchesSince` (134) reads all pages already
  - packages/sync-coordinator/src/service/store-manager.ts   # `acquire` (180-239), `evictFromDisk` (461-494), `evictLRU` (499), `closeStore` and `pendingCloses`
  - packages/sync-coordinator/test/disk-eviction.spec.ts   # new
  - packages/sync-coordinator/test/s3-coverage.spec.ts   # new
  - packages/sync-coordinator/test/store-manager.spec.ts
  - packages/sync-coordinator/README.md   # § S3 Durable Storage (103)
repro: shown by a run on the v6.4.0 source; the cause was read there.
severity: data-loss
likelihood: edge-case
difficulty: hard
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

1. A device sends edits. The server applies them, starts the upload of the batch and confirms.
2. The upload fails: a timeout, a rate limit, expired credentials. `storeBatch(...).catch` writes one log line. Nothing tries again.
3. The database is idle for `DISK_EVICTION_IDLE_MS` (one hour). `onEvictStore` asks whether the bucket has any snapshot. It has one from last week, so the folder is deleted.
4. The next open restores last week's snapshot and the batches that arrived. The failed one is missing. The device that sent it has its confirmation and does not send it again.

# A second fault in the restore

`downloadLatestSnapshot` lists the snapshots and reads only the first page, which holds the 1000 oldest keys. Snapshots are never removed (`maxRetained` is read nowhere). With more than 1000 of them a restore starts from an old snapshot. The batches since then usually make up for it, but it takes longer every day, and a missing batch that a newer snapshot did contain is lost.

# Expected

A local copy is deleted only when everything in it can be restored from the bucket.

# Direction

**Know what is covered.** `S3Coverage` keeps in memory, for each database, whether the bucket has a base, and which applied batches are not confirmed there.

- An applied batch is added before its upload starts and removed when the upload succeeds. A failed one stays.
- A successful snapshot covers every batch that was applied before the snapshot started to read, and becomes the base.
- A finished restore sets the base.
- All snapshots (after an apply, by hand, before a removal) go through one function that keeps this record. It holds a reference to the store until the snapshot has been read.

**Decide with it.** `canEvictFromDisk(databaseId)`:

| State | Answer |
|---|---|
| Base present, nothing unconfirmed | delete |
| Something unconfirmed | open the store, upload a snapshot, keep the folder this time; the next pass finds it covered |
| Not known to this process, because it restarted | see below |

**After a restart** the process does not know what a folder holds. It must not simply upload a snapshot of it. The folder may be an old, incomplete copy left by the fault in the prerequisite, and its snapshot would become the newest one. Today such a copy heals when it is deleted.

- No data in it: delete it, as today.
- It holds a saved checkpoint of an unfinished snapshot transfer: neither upload nor delete. Log it.
- Otherwise: replay all batches of the bucket since its newest snapshot into the copy (applying a batch twice changes nothing), then upload a snapshot and keep the folder this time. Share the replay with `restoreFromS3`.

**Races in `StoreManager`:**

- `evictFromDisk` awaits the answer, and the store can be opened meanwhile. Compare the entry of `closedStores` with the one read before the await, and skip if it is another one or gone.
- The deletion itself is registered in `pendingCloses` in the same synchronous step as that comparison, so that `acquire` waits for it. Otherwise files are deleted while a new store is created in the folder.
- `evictLRU` moves into the part of `acquire` that two callers share through `pendingOpens`. Today its await lies before that point, and two callers can open the same folder.

**The marker.** An unfinished restore is recorded with `RESTORE_PENDING` from the prerequisite. Do not add a second marker for a removal that was cut short; deleting `CURRENT` first covers it.

**Read all pages** in `downloadLatestSnapshot`. The keys start with their time, so keep only the last key of each page.

# Edge cases

- The bucket cannot be reached for days: nothing is deleted and the disk fills. Log it once per database and pass, with the number of databases that are waiting.
- The snapshot before a removal fails: keep the folder and try again in the next pass.
- A snapshot is already running (`Snapshot already in progress`): the answer is no, and the next pass asks again.
- A snapshot is held in memory as a whole (`debt-sync-s3-snapshot-in-memory`). This ticket makes more of them, so upload them one after the other within a pass.

# Not covered

The server confirms before the upload has finished. Losing the disk in between still loses the edits. Confirming after the upload would make every edit wait for the bucket. Whether to offer that as a setting is a decision of its own.

Old snapshots are still never removed.

# Formats

Nothing changes in the store, in the objects in the bucket or in messages. No query is involved, so `BUILTIN_SEMANTICS_EDITION` does not rise.

# Tests

`packages/sync-coordinator/test/_fake-bucket.ts` holds an in-memory bucket already. It returns every key in one page, so paging has to be added to it.

`disk-eviction.spec.ts`, with a fake bucket that returns one key per page:

- One batch upload fails, then the removal pass runs, then the store opens again: every edit is there. It fails today.
- All uploads succeed: the folder is deleted without a new snapshot.
- The upload fails and so does the snapshot: the folder stays.
- The upload fails, the process restarts, the pass runs: every edit is there after a restore.
- After a restart, with a folder that is older than the bucket: the uploaded snapshot holds the bucket's batches. With an empty folder: no snapshot is uploaded.
- Three snapshots on three pages: the restore takes the newest.

`s3-coverage.spec.ts`: a batch that is applied while a snapshot reads is not covered by it.

`store-manager.spec.ts`: a store opened during the answer keeps its folder; an `acquire` during the deletion waits and then opens a new store; two `acquire` calls at the limit of open stores share one open.

# Reproduction

`dataDir` is a new, empty folder. The bucket is a `Map` behind the S3 client that the batch store and the snapshot store share. Some members used here are private, so TypeScript needs a cast.

```js
import { CoordinatorService, DEFAULT_CONFIG } from '@quereus/sync-coordinator';

process.env.DISK_EVICTION_IDLE_MS = '1';  // read by the constructor
const service = new CoordinatorService({
	config: { ...DEFAULT_CONFIG, dataDir },
	s3Config: { bucket: 'b', region: 'x', credentials: { accessKeyId: 'x', secretAccessKey: 'x' } },
});
const bucket = new Map();
let failBatches = false;
service.s3BatchStore.client.send = async cmd => {
	const i = cmd.input;
	switch (cmd.constructor.name) {
		case 'PutObjectCommand':
			if (failBatches && i.Key.includes('/batches/')) throw new Error('503 SlowDown');
			bucket.set(i.Key, Buffer.from(i.Body));
			return {};
		case 'GetObjectCommand': {
			const body = bucket.get(i.Key);
			return { Body: { transformToString: async () => body.toString(), transformToByteArray: async () => body } };
		}
		case 'ListObjectsV2Command': {
			const keys = [...bucket.keys()].filter(k => k.startsWith(i.Prefix) && (!i.StartAfter || k > i.StartAfter)).sort();
			return { Contents: keys.map(Key => ({ Key })), KeyCount: keys.length };
		}
	}
};

const site = n => new Uint8Array(16).fill(n);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let n = 0;
const push = async value => {
	const hlc = { wallTime: BigInt(Date.now()), counter: ++n, siteId: site(7), opSeq: 0 };
	const { applied } = await service.applyChanges('demo', { siteId: site(7) }, [{
		siteId: site(7), transactionId: `t${n}`, hlc, schemaMigrations: [],
		changes: [{ type: 'column', schema: 'main', table: 'item', pk: [n], column: 'v', value, hlc }],
	}]);
	await sleep(300);  // the uploads run in the background
	return applied;
};
const served = async () => (await service.getChangesSince('demo', { siteId: site(9) }))
	.changeSets.flatMap(cs => cs.changes).map(c => c.value).sort();

await push('first');                // uploaded, with the first snapshot
failBatches = true;
console.log(await push('second'));  // 1: confirmed to the client, and the upload fails
failBatches = false;                // the bucket is healthy again
console.log(await served());

const stores = service.storeManager;
stores.get('demo').lastAccess = 0;  // idle for long
await stores.cleanup();             // closes the store
await sleep(10);
await stores.cleanup();             // deletes the folder
console.log(await served());        // opens again, from the bucket
// today: ['first', 'second'], then ['first']
// expected: ['first', 'second'] both times
```
