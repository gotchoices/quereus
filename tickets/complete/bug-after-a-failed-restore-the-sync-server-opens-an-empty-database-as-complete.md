---
description: The sync server fetches a database it has no local copy of from cloud storage. If that download failed once, the next connection got an empty or half-filled database that the server took for complete. The server now restores again from nothing, and devices get a temporary error until it succeeds.
architecture: docs/sync-coordinator.md
files:
  - packages/sync-coordinator/src/service/store-manager.ts
  - packages/sync-coordinator/src/service/coordinator-service.ts
  - packages/sync-coordinator/src/service/s3-snapshot-store.ts
  - packages/sync-coordinator/src/server/websocket.ts
  - packages/sync-coordinator/src/server/routes.ts
  - packages/quereus-sync-client/src/sync-client.ts
  - packages/sync-coordinator/test/store-manager.spec.ts
  - packages/sync-coordinator/test/s3-restore.spec.ts
  - packages/sync-coordinator/test/_fake-bucket.ts
  - packages/sync-coordinator/test/websocket.spec.ts
  - packages/sync-coordinator/test/http.spec.ts
  - packages/quereus-sync-client/test/sync-client.spec.ts
  - packages/sync-coordinator/README.md
  - docs/sync.md
  - docs/sync-protocol.md
  - docs/sync-coordinator.md
severity: data-loss
likelihood: edge-case
---

# What was built

- **Unfinished restore.** With cloud storage configured, a store folder that has no LevelDB `CURRENT` file, or that holds the marker file `RESTORE_PENDING`, counts as new. The server writes the marker, opens LevelDB, clears it, restores, and removes the marker last. An unfinished copy is never served. Without cloud storage configured, a marked folder is refused and left as it is.
- **Cut-short removal.** Disk eviction deletes `CURRENT` first, so what is left of a half-deleted folder counts as new.
- **Batches without a snapshot.** A database that has no snapshot yet is restored from all of its batches.
- **Temporary error.** A failed open or restore is a `StoreUnavailableError`. WebSocket clients get `STORE_UNAVAILABLE` (not fatal, close code 1013); both HTTP `/changes` routes answer 503 with the same code.
- **Client backoff.** The client resets its reconnect delay when the handshake is accepted, not when the socket opens. Clients already released retry about once a second during an outage.

# Review findings

**Checked:** the whole `ticket(implement): bug-after-a-failed-restore-the-sync-server-opens-an-empty-database-as-complete` diff; the paths that open, share, close and evict a store; the snapshot and batch download code; `applySnapshotStream`; the handshake, session registration and HTTP routes; the client's connect, error and reconnect code; the bundled LevelDB source for the durability claim; every document the change touches; the open tickets on the same files.

**Fixed in this pass**

- *HTTP replies exposed internal text.* `StoreUnavailableError` says its message must not reach a client, but the HTTP routes sent it, and the new "restore did not finish" message contains the server's folder path. Both `/changes` routes now answer `503 STORE_UNAVAILABLE` with the general sentence, and the `/snapshot` stream ends with that sentence. The code and sentence are defined once, on the error class. One test added in `http.spec.ts`; README and `docs/sync-coordinator.md` updated.
- *A store was served although its marker could not be removed.* The next open would then have emptied it, with changes the server had confirmed but not uploaded. `bug-the-sync-server-deletes-its-copy-although-an-upload-failed`, which the handoff named for this, does not cover it. The open now fails as temporary and the retry restores again. Not tested: it is a plain propagated error, and a failing file removal cannot be produced portably.
- *A comment claimed more durability than LevelDB gives.* See the first tripwire.
- *Two new tests polled without a limit.* Mocha's timeout does not stop such a loop, so a failure would have kept the test process running. Both are bounded now; the server one uses the existing `waitFor`.

**Tripwires, recorded as `NOTE:` comments in `store-manager.ts`**

- `finishRestore`: a LevelDB log replaced just before the synced write is flushed only when its background compaction ends, so a power loss in that moment can still lose restored data.
- `openStore`: an unfinished copy too damaged for LevelDB to open stays refused until its folder is removed by hand.

**New tickets:** none. The other faults seen are already tracked: the removal racing with an open, two opens at the store limit, only the first page of snapshots being read (`bug-the-sync-server-deletes-its-copy-although-an-upload-failed` and `bug-the-sync-server-keeps-old-backups-and-mishandles-databases-at-its-limits`), and whether to get past an unreadable snapshot (`blocked/bug-coordinator-stale-snapshot-blocks-store-open`). The first of these got a line about the shared fake bucket.

**Left as it is**

- An open that is running when `shutdown()` starts can finish afterwards. The existing `NOTE:` in `acquire` describes it. If the process exits, the marker stays and the next start restores again.
- Logs are off unless `DEBUG` is set, which is part of the blocked ticket.
- The order of deletion in `evictFromDisk` has no test of its own; its result has one.

**Tests cut:** none. Each covers a separate behaviour of the fix.

**Validation:** sync-coordinator 152 tests passing, sync-client 119 passing; typecheck of both packages and lint pass. The full `yarn test` was not run, because no other package's source changed.
