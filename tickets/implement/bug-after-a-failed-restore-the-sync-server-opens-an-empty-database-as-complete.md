---
description: The sync server fetches a database it has no local copy of from cloud storage. If that download fails once, the next connection gets an empty or half-filled database that the server takes for complete. New devices then load it with data missing, and the server's next backup of it takes the place of the good one.
architecture: docs/sync-coordinator.md
files:
  - packages/sync-coordinator/src/service/store-manager.ts   # `openAndRestore` (374-387), `openStore` (389-427, `isNew` at 399), `evictFromDisk` (461-494)
  - packages/sync-coordinator/src/service/coordinator-service.ts   # `restoreFromS3` (738-781), `registerSession` (543)
  - packages/sync-coordinator/src/server/websocket.ts   # the catch of the handshake (174-184)
  - packages/quereus-sync-client/src/sync-client.ts   # `handleServerError` (461), reads the `fatal` flag; no change
  - packages/sync-coordinator/test/store-manager.spec.ts
  - packages/sync-coordinator/test/websocket.spec.ts
  - packages/sync-coordinator/README.md   # § S3 Durable Storage (87)
  - docs/sync.md   # the operator note on snapshots (~455)
  - docs/sync-protocol.md   # § Server Errors: Fatal vs Transient (574)
repro: shown by a run on the v6.4.0 source; the cause was read there.
severity: data-loss
likelihood: edge-case
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

S3 is configured and the server has no local folder for a database: a new machine, or the folder was removed after an idle period.

1. A device connects. `openStore` sees no folder, sets `isNew`, and LevelDB creates the folder.
2. `restoreFromS3` starts. The download fails, or the process stops in the middle.
3. The store is closed and the error goes to the device. The folder stays.
4. The next device connects. The folder exists, so `isNew` is false and nothing is restored. The server serves an empty database, or the part that had arrived.
5. The first change that a device sends triggers a snapshot of this copy, because the process knows of no earlier one. It is now the newest in the bucket, and every later restore uses it.

There is a second fault in step 3. The handshake reports every failure as `AUTH_FAILED` with `fatal: true`, so the device stops reconnecting because the server could not reach its storage for a moment.

# Why

A folder that exists is taken as proof that its content is complete.

# Expected

- A copy whose restore did not finish is never served. The next open starts the restore again from nothing.
- While storage cannot be reached, devices get a temporary error and try again by themselves.

# Direction

**A marker for an unfinished restore.** `RESTORE_PENDING`, an empty file inside the store folder. LevelDB ignores files it does not know.

- `openStore` creates the folder and writes the marker before LevelDB creates its files, but only when a restore will follow (`onStoreCreated` is set).
- A store counts as new when the marker is there, or when LevelDB's file `CURRENT` is not.
- `openAndRestore` clears a new store before it restores: it deletes all keys through the open handle. It must not delete the folder. Another process may hold LevelDB's lock, and the open handle proves that it does not.
- The marker is removed after the restore has finished, as the last step.
- Without S3 nothing is cleared, ever. A folder that lost its `CURRENT` file then opens or fails as it does today.
- When a step after LevelDB's open fails (`createSyncModule` too), the handle is closed. Today the lock stays held until the process ends.

**Cut-short removal.** `evictFromDisk` deletes the folder file by file. If the process stops there, the rest looks like a store. Delete `CURRENT` first. What is left then counts as new.

**Batches without a snapshot.** `restoreFromS3` returns early when there is no snapshot and ignores the uploaded batches. A database younger than its first snapshot then starts empty although all its changes are in the bucket. Replay `listBatchesSince(databaseId, '')` in that case.

**A temporary error.** From now on every open during an outage fails, where today only the first one does. So the reply has to change with it:

- A failure to open or restore the store gets a type of its own. The handshake answers with the code `STORE_UNAVAILABLE`, `fatal: false`, one general sentence and no internal details, and closes the socket with 1013. The details go to the log.
- A failed authentication, an invalid database ID and a rejected connection stay fatal.
- The client needs no change. It trusts the flag and reconnects with its growing delay after the close.

# Edge cases

- Two devices connect during a restore: `pendingOpens` already gives both the same promise, so both get the temporary error if it fails.
- The restore finished and removing the marker failed: the next open restores again. That is slow and correct, provided that every accepted change was uploaded. Changes that were not are the subject of `bug-the-sync-server-deletes-its-copy-although-an-upload-failed`. Log it.
- **A snapshot that this version cannot read** now keeps the database closed for good. `bug-coordinator-stale-snapshot-blocks-store-open` (backlog) describes that state. Today the second attempt opens an empty database instead. Decide that ticket together with this one. Until then the log line names the object keys of the snapshot.
- **Copies that are already incomplete** cannot be recognized. The operator note says what to do: stop the server, keep a copy of the folder, remove the bad snapshot from the bucket if one was uploaded, remove the folder, start.

# Formats

The content of the LevelDB store and the objects in the bucket do not change. There is one new empty file while a restore runs; an older version ignores it and then behaves as today. One new error code, which older clients treat as temporary because of the flag; the protocol version stays. No query is involved, so `BUILTIN_SEMANTICS_EDITION` does not rise.

# Tests

`store-manager.spec.ts`, "unfinished restore":

- The first restore throws. The second `acquire` runs the restore again and gets the full data. It fails today: the second one returns an empty store.
- The first restore writes half its keys and throws. After the second one, no key is there that the snapshot does not hold.
- The folder holds a marker from a stopped process: restored again.
- The folder has no `CURRENT`: restored with `onStoreCreated`, not cleared without it.
- `createSyncModule` throws: the same process can open the store afterwards.
- A finished restore leaves no marker, and the next open does not restore.

`restoreFromS3` with a fake bucket that holds batches and no snapshot: the changes are there.

`websocket.spec.ts`: a store that cannot open gives `STORE_UNAVAILABLE` with `fatal: false`. A bad token still gives `AUTH_FAILED` with `fatal: true`.

# Reproduction

`dataDir` is a new, empty folder.

```js
import { StoreManager } from '../src/service/store-manager.js';  // from packages/sync-coordinator/test

let restores = 0;
const m = new StoreManager({
	dataDir, maxOpenStores: 3, idleTimeoutMs: 1e9, cleanupIntervalMs: 1e9,
	onStoreCreated: async () => { if (++restores === 1) throw new Error('storage cannot be reached'); },
});
await m.acquire('db1').catch(e => console.log(e.message));  // storage cannot be reached
const entry = await m.acquire('db1');
console.log(restores, entry.isNew);
// today: 1, false: the folder of the failed attempt is there, so nothing is restored
// expected: 2, true
```

Through `CoordinatorService`, with a bucket that holds a snapshot of rows 1 to 3 and a batch with row 4:

```js
// first open while every request to the bucket fails: rejected
// second open, bucket healthy again
// today: no request to the bucket, and no rows; rows 1 to 3 if only the batch had failed to download
// expected: rows 1 to 4
// then a client sends row 5, and a server without a local copy restores
// today: only row 5
// expected: rows 1 to 5
```
