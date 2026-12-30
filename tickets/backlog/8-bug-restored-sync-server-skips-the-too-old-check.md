description: After the sync server restores a database from its cloud backup, a device that was away too long is no longer told to start fresh, so rows that others deleted stay on it or come back for everyone.
architecture: docs/sync-protocol.md#client-snapshot-bootstrap
files:
  - packages/sync-coordinator/src/service/coordinator-service.ts   # getChangesSince: checks the history limit only when the client sends a position
  - packages/quereus-sync-client/src/sync-client.ts                # requestChangesFromServer: sends no position to a server it does not know
difficulty: medium
repro: verified
severity: wrong-result
likelihood: contrived
tradeoffs: It needs a host with cloud storage configured, a restore, and a device absent for longer than the retention period, while a stricter check would make some devices download a full copy they do not need.
----
# A missing position is taken to mean a new device

The server forgets deletions older than the retention period. A device whose last position is older than that is refused a partial update and downloads a full snapshot, so it cannot miss a deletion. `getChangesSince` makes that check only if the client sends a position.

A restored database has a new server identity. The client has no position for that identity and sends none. The server treats it as a new device and sends the changes it still has, without the forgotten deletions.

## Reproduction (2026-12-24, real service and `SyncClient`, a local stand-in for S3; commits 0bf6ea84c and d6b5a3aa7, and tag v6.4.0)

Retention was forced to 1 ms and pruning run by hand.

1. Devices A and B share some rows. B goes offline.
2. A deletes one of them. The server prunes the record of the deletion, then takes a snapshot.
3. The server's local copy is evicted and restored. B reconnects.

B keeps the deleted row and reports that it is in sync. If B wrote that row originally, B sends it again, and it returns on the server and on new devices. The replicas then differ permanently with no error. Without the restore, B is refused, takes a snapshot, and all devices agree.

## Expected

A device that already holds synced data and has no position for this server gets the same treatment as one whose position is too old. Either the client says that it is not empty, or the restored server keeps the identity it had, so that existing positions stay valid.

## Related

`bug-sync-resent-insert-returns-pruned-row` also ends with a deleted row coming back, but through a lost acknowledgement. The remedy it suggests, remembering what each device has sent, does not cover the device that merely keeps the row.


## When this is fixed

The README of `packages/sync-coordinator` lists this fault under "S3 Durable Storage (Optional)"; remove or correct that entry. The `NOTE:` at `parseS3ConfigFromEnv` (`packages/sync-coordinator/src/service/s3-config.ts`) names this ticket as one of two reasons why the stock server does not read the `S3_*` variables. If the other one is fixed too, decide whether to connect them.
