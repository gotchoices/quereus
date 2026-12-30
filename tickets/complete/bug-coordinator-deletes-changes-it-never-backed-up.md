description: The sync server can confirm a change to a device although saving it to cloud storage failed, and later delete its only local copy, so the change is missing for every other device.
architecture: docs/sync-protocol.md
files:
  - packages/sync-coordinator/src/service/coordinator-service.ts   # applyChanges: batch upload not awaited; onEvictStore: checks only that some snapshot exists
  - packages/sync-coordinator/src/service/s3-batch-store.ts
  - packages/sync-coordinator/README.md
difficulty: medium
repro: verified
severity: corruption
likelihood: unusual
tradeoffs: Only hosts that construct the service themselves with cloud storage are exposed, and the change comes back if the device that wrote it reconnects with a new client.
----
# Eviction checks that a snapshot exists, not that every confirmed change is in cloud storage

**Closed 2026-12-30 as a duplicate of `bug-the-sync-server-deletes-its-copy-although-an-upload-failed`, which fixed it, restarts included, and has passed review. The text below describes the server before that fix.**

With S3 storage configured, `CoordinatorService` keeps a local database as a cache over snapshots and change batches in the bucket. `applyChanges` starts the upload of each batch without waiting for it and logs a failure as non-fatal. When the database has been idle, `onEvictStore` allows its local directory to be deleted if any snapshot exists.

## Reproduction (2026-12-24, real service and `SyncClient`, a local stand-in for S3; commits 0bf6ea84c and d6b5a3aa7, and tag v6.4.0)

A snapshot exists. A device pushes a row, and the upload of that batch is refused. The device is told that the push succeeded and has nothing left to send. The idle database is evicted and restored when a new device connects, and that device gets everything except the row, with no error.

If the device that wrote the row starts a new client, it pushes everything again, because the restored server has a new identity. A client that only reconnects its socket does not. If the device never returns, the row is lost to everyone else.

## Expected

A local copy is not deleted while it holds a confirmed change that is not in cloud storage. The batches still waiting have to be known after a server restart as well. Waiting for the upload before confirming a push would also work, at the cost of slower pushes and of refusing them while storage is unavailable.
