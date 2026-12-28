description: A change made just before the app closes can be saved on the device but never sent to other devices, and nothing records that it was missed.
architecture: docs/sync.md
files:
  - packages/quereus-sync/src/sync/sync-manager-impl.ts     # enqueueTransactionCommit, handleTransactionCommit, whenCommitsSettled
  - packages/quoomb-web/src/worker/quereus.worker.ts        # close: closes the sync metadata store first, without waiting
  - packages/quereus-sync/README.md
  - docs/sync.md
difficulty: hard
repro: verified
severity: wrong-result
likelihood: normal-use
tradeoffs: The common case can be reduced cheaply by draining before close; closing the crash window as well needs a durable marker in every local commit and only works on providers with atomic batches.
----
# Sync records a local commit after the commit, and forgets it if that fails

A local transaction commits to the database first. `SyncManagerImpl` then records it in a separate metadata store, from an event, on a queue nobody waits for (`enqueueTransactionCommit`). That record is what gets sent to other devices. If it is never written, the devices disagree from then on.

## Reproductions (2026-12-24, commit 0bf6ea84c and tag v6.4.0)

- **Ordinary close, LevelDB.** Commit an insert, close the metadata store, then close the database. The row is on the device and is never offered to a peer. The only trace is a console line saying the store is closed. Updates and deletes are lost the same way.
- **One failed metadata write.** `handleTransactionCommit` logs it, emits one `error` status and drops the batch. Later writes sync normally.
- **A crash between the two commits** (in-memory providers). The change is on the device and never sent. The same gap affects schema changes.

For the ordinary close, the result depends on the order in which the stores are closed, with ten attempts each:

| Order | Attempts that lost the write |
| --- | --- |
| metadata store, `StoreModule.closeAll()`, database | 10 |
| database, metadata store | 10 |
| `StoreModule.closeAll()`, database, metadata store | 0 |

The last order works only because `closeAll` happens to take long enough. quoomb-web's worker closes the metadata store before the database and does not wait for the queue. That was read, not run. Neither the sync README nor `docs/sync.md` gives a closing order.

`findTablesWithUnrecordedRows()` notices a lost insert afterwards. Nothing notices a lost update or delete.

By reading only: LevelDB commits the data with a disk sync but the metadata batch without one, so a power failure could lose metadata written some time earlier.

## Expected

1. A supported way to finish recording before closing. `whenCommitsSettled()` does this, but it is documented as a test hook and is missing from the `SyncManager` interface. quoomb-web should use it, and the README should show the closing order.
2. A commit that was not recorded is noticed at the next open and either recorded or reported. On an atomic provider, a "not yet recorded" entry written in the same batch as the data and removed once the metadata is written would do it.

The first is cheap and fixes the case users will meet. If the second is declined, the documentation should say that a crash can lose a change for sync; today it says so only for writes made while sync is detached.
