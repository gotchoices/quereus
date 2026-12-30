---
description: The sync server confirms a device's edits and then copies them to cloud storage in the background. If that copy failed, the server deleted its local copy an hour later all the same, and the edits were gone. It now deletes a local copy only when cloud storage holds everything in it, and uploads a full backup first if not.
prereq: bug-after-a-failed-restore-the-sync-server-opens-an-empty-database-as-complete
architecture: docs/sync-coordinator.md
files:
  - packages/sync-coordinator/src/service/s3-coverage.ts   # new: what the bucket holds of each copy
  - packages/sync-coordinator/src/service/copy-merge.ts   # new: adds the bucket's state to a copy of unknown origin
  - packages/sync-coordinator/src/service/coordinator-service.ts   # applyChanges, applyToCopy, loadFromBucket, takeSnapshot, completeFromBucket, canEvictFromDisk
  - packages/sync-coordinator/src/service/s3-snapshot-store.ts   # createSnapshot hooks, lastFailureAt, findLatestSnapshotKey
  - packages/sync-coordinator/src/service/store-manager.ts   # acquire, makeRoomAndOpen, evictFromDisk, evictClosedStore, runExclusively
  - packages/sync-coordinator/test/disk-eviction.spec.ts   # new
  - packages/sync-coordinator/test/s3-coverage.spec.ts   # new
  - packages/sync-coordinator/test/store-manager.spec.ts
  - packages/sync-coordinator/test/_fake-bucket.ts   # listing in pages
  - packages/sync-coordinator/README.md   # § S3 Durable Storage
  - docs/sync-coordinator.md   # § Cloud Storage and Local Copies
  - docs/sync.md   # § Snapshot wire-format version, operator note
repro: verified; the script of the implement ticket printed ['first', 'second'] then ['first'] on the old build, and both rows both times on the new one
severity: data-loss
likelihood: edge-case
difficulty: hard
---

# What was built

- **Record of what is covered.** `S3Coverage` keeps two facts per database, in memory. "Covered": the bucket holds everything in the local copy, so the copy can be deleted. "Complete": the copy holds everything in the bucket, so a snapshot of it may become the newest one.
- **Decision.** `canEvictFromDisk` deletes a covered copy. Otherwise it uploads a snapshot and keeps the folder until the next idle period. An empty folder left by an earlier process needs no snapshot. A folder with an unfinished snapshot transfer is neither uploaded nor deleted.
- **One way to make a snapshot.** `takeSnapshot` serves all three callers (after an apply, by hand, before a removal). It holds the store until the snapshot has been read.
- **Restore.** The newest snapshot is found over all pages of the listing.
- **Races in `StoreManager`.** A folder is kept if its store was opened during the decision. An open waits for a running deletion. Two opens of one database at the limit of open stores share one open. Eviction passes no longer overlap.

# Where this differs from the implement ticket

The ticket wanted a restarted server to replay the batches since the newest snapshot into the old copy, on the ground that applying a batch twice changes nothing. Both halves turned out to be wrong:

- The newest snapshot can hold changes that are in no batch (this ticket makes that more common), and the replay would not add them. The next snapshot would then hide them.
- Applying a batch again does change something once its table has been dropped. In a run, rows 1 and 2 of a dropped table came back, and after a re-create they appeared in the new table of the same name.

So `completeFromBucket` rebuilds the bucket's state in memory with the same code as a restore, brings both schemas level, and then applies its changes to the copy. It also runs before the first snapshot after an apply or by hand, not only before a removal, because an incomplete copy does the same damage there. While it runs, a client's schema change waits (`applyToCopy`); data changes do not.

# Tests added

`disk-eviction.spec.ts` (service with a fake bucket, one key per page)

- A copy whose uploads all succeeded is deleted, without a new snapshot.
- A copy with a failed batch gets a snapshot, is deleted one pass later, and every row is restored.
- If the snapshot fails too, the folder stays.
- A restore takes the newest of three snapshots on three pages.
- After a restart: a batch that failed before it is covered.
- After a restart: a copy older than the bucket gets a row that only a snapshot holds and one that only a batch holds, before its own snapshot is uploaded.
- After a restart: rows of a table dropped in a failed batch do not come back.
- After a restart: an empty folder is deleted without a snapshot.
- After a restart: a folder with an unfinished snapshot transfer is neither uploaded nor deleted.

`s3-coverage.spec.ts`: a batch applied while a snapshot reads is not covered by it.

`store-manager.spec.ts`: the three races above (the two about deletion, and the shared open at the limit).

Each fault was put back in a scratch copy, one at a time (eight in all), and the matching test failed each time.

# Validation

All 165 tests of the package pass, run as three parallel groups; typecheck passes. The full `yarn test` was not run: no other package's source changed, and none depends on this one.

# Known gaps

- **No test** for a client's schema change waiting for a running merge, for the retry delay below, or for eviction passes not overlapping.
- **Unreadable newest snapshot.** After a restart, a server that still has a local copy makes no new snapshot of it and keeps the folder until an operator moves the object. Before, the next snapshot of the copy became the newest one. Uploading over a backup nobody could read seemed the worse choice; it belongs to the open question in `blocked/bug-coordinator-stale-snapshot-blocks-store-open`, where it is noted.
- **Cost.** One extra download per database after each restart, with the whole database in memory once more. Not measured on a large database.
- **Later retry.** A snapshot that failed after an apply is tried again after the snapshot interval (5 minutes), no longer on the next apply, because an attempt can now include a download.
- **Rows a merge adds are not broadcast.** Connected clients get them with their next `get_changes`.
- **Deletions pruned long ago.** A folder older than the retention period can bring back a row whose deletion has been pruned from the bucket. The server already served such a folder before.
- Removed as unused: `S3SnapshotStore.hasSnapshot` and `forceSnapshot`. The class is exported.

# Tripwires, recorded as `NOTE:` comments in `coordinator-service.ts`

- `canEvictFromDisk`: a request that S3 never answers stops all evictions, because the client has no request timeout.
- `replayBatches`: if the server's clock is set back after a snapshot, batches uploaded before it has caught up are skipped by a restore.
- `completeFromBucket`: the memory cost above.

# Other tickets touched

- `backlog/7-bug-coordinator-deletes-changes-it-never-backed-up` is the same fault. It carries a note to close it once this passes review.
- `backlog/bug-the-sync-server-keeps-old-backups-and-mishandles-databases-at-its-limits`: the fixed parts are struck out. Old snapshots are still never removed.
- `implement/bug-coordinator-ignores-its-documented-s3-settings` counts this fault among three open bugs; two are left.
