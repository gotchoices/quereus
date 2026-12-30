---
description: The sync server fetches a database it has no local copy of from cloud storage. If that download failed once, the next connection got an empty or half-filled database that the server took for complete. The server now restores again from nothing, and devices get a temporary error until it succeeds.
architecture: docs/sync-coordinator.md
files:
  - packages/sync-coordinator/src/service/store-manager.ts   # `openAndRestore`, `openStore`, `finishRestore`, `fileExists`, `evictFromDisk`, `StoreUnavailableError`
  - packages/sync-coordinator/src/service/coordinator-service.ts   # `restoreFromS3`, `loadSnapshot`, `replayBatches`
  - packages/sync-coordinator/src/service/s3-snapshot-store.ts   # `downloadLatestSnapshot`, `DownloadedSnapshot`
  - packages/sync-coordinator/src/server/websocket.ts   # `rejectHandshake`
  - packages/quereus-sync-client/src/sync-client.ts   # `reconnectAttempts` reset moved to `handleHandshakeAck`
  - packages/sync-coordinator/test/store-manager.spec.ts   # "unfinished restore"
  - packages/sync-coordinator/test/s3-restore.spec.ts   # new
  - packages/sync-coordinator/test/_fake-bucket.ts   # new, in-memory S3 client
  - packages/sync-coordinator/test/websocket.spec.ts   # "Refused handshake"
  - packages/quereus-sync-client/test/sync-client.spec.ts
  - packages/sync-coordinator/README.md   # § S3 Durable Storage
  - docs/sync.md
  - docs/sync-protocol.md
  - docs/sync-coordinator.md
severity: data-loss
likelihood: edge-case
difficulty: medium
---

# What changed

**Unfinished restore.** With `onStoreCreated` set (cloud storage configured), a store whose folder has no `CURRENT` file or holds the marker `RESTORE_PENDING` counts as new. `openStore` writes the marker, opens LevelDB, clears all keys through the handle, creates the sync module, restores, and removes the marker last. Any failure after LevelDB's open closes the handle.

**Cut-short removal.** `evictFromDisk` deletes `CURRENT` before the rest of the folder.

**Batches without a snapshot.** `restoreFromS3` now replays all batches when there is no snapshot.

**Temporary error.** Opening or restoring fails with `StoreUnavailableError`. The handshake answers `STORE_UNAVAILABLE`, `fatal: false`, one general sentence, close code 1013. Everything else still gives `AUTH_FAILED`, `fatal: true`, 4001. An `acquire` during shutdown is also `StoreUnavailableError`; it used to stop the device from reconnecting to a restarting server.

**Log.** The object key is logged when a snapshot or batch cannot be read or applied.

# Where it differs from the ticket

- **The client did need a change.** The ticket relied on its growing reconnect delay, but `reconnectAttempts` was reset as soon as the socket opened, so a refused handshake was retried at the shortest delay for ever. It is now reset when the handshake is accepted. Clients already released keep retrying about once a second during an outage.
- **Marker present, no storage configured.** The ticket did not cover this. The open is refused and nothing is cleared, because an unfinished copy must not be served. An operator who tried S3, saw restores fail and turned it off again has to remove those folders; the README says so.
- **A synced write before the marker is removed** (`finishRestore`). LevelDB leaves writes in the OS cache, so a power loss could otherwise keep the removal and lose restored data. Not tested.
- **`stat` instead of `existsSync`.** `existsSync` answers "missing" for any failed check, and "missing" now clears the store.
- **`bug-coordinator-stale-snapshot-blocks-store-open`** moved from `backlog/` to `blocked/` with a brief. The state it describes is now real, and its policy is a human's choice. Until then the database stays closed.

# Tests

Each server test was checked by breaking the matching piece of code and seeing it fail. The client test failed before the client change.

| Test | Verifies |
|---|---|
| store-manager: restores again, into an empty store, after a restore failed halfway | the second `acquire` restores, and no key of the first attempt is left |
| store-manager: restores a store that a stopped process left unfinished | the marker alone causes clear and restore |
| store-manager: does not restore again once a restore has finished | no marker left, next open does not restore |
| store-manager: restores a folder without CURRENT | what a cut-short removal leaves counts as new |
| store-manager: clears nothing when no restore is configured | data survives a missing `CURRENT`; a marked folder is refused, not cleared |
| store-manager: releases the LevelDB lock when a step after the open fails | `createSyncModule` throwing does not lock the folder |
| s3-restore: serves nothing until snapshot and batches have both arrived | full outage, then only batches failing, then all rows; the next snapshot is complete too |
| s3-restore: replays every batch of a database that has no snapshot yet | batches alone restore the database |
| websocket: a store that cannot open gives a temporary error, without details | exact message, close code 1013, and the same handshake works once the cause is gone |
| websocket: a bad token gives a fatal error | `AUTH_FAILED`, `fatal: true`, 4001 |
| sync-client: backs off while the server refuses each handshake | attempt counter grows on refusals and restarts after an accepted handshake |

# Known gaps

- **HTTP routes are unchanged.** During an outage they answer 500 (`GET_CHANGES_FAILED`, `APPLY_CHANGES_FAILED`) with the underlying error text, as before. The ticket asked only for the handshake. `StoreUnavailableError` would make a 503 easy to add.
- **Logs are off by default** (the `debug` library), so an operator sees no cause unless `DEBUG` is set. Option A of the blocked ticket covers the unreadable snapshot only.
- **The order of deletion in `evictFromDisk`** has no test of its own; only its result (a folder without `CURRENT`) is tested.
- **A failed removal of the marker** is logged and the store is served; not tested. The next open then restores again and loses changes that were never uploaded, which is the subject of `bug-the-sync-server-deletes-its-copy-although-an-upload-failed`.
- That ticket plans a fake bucket with one key per page. `FakeBucket` returns everything in one page and would need that added.
