---
description: A person saves a change and closes the app or the tab at once. The change stayed on their device, but other devices never got it and nobody was told. Now the app notes each change on disk before saving it, and sends whatever is still noted at the next start.
prereq: bug-a-commit-never-returns-when-browser-storage-is-full
architecture: docs/sync-transactions.md#pending-captures
files:
  - packages/quereus/src/core/database-events.ts               # the hook's types, `onBeforeTransactionCommit`, `announceCommit`, `reportOutcome`
  - packages/quereus/src/core/database-transaction.ts          # `commitTransaction`, `announceCommit`, `getChangedRows`, `netChanges`, `tablesUnderKey`
  - packages/quereus/src/core/database.ts                      # `Database.onBeforeTransactionCommit`, `findTableByKey`
  - packages/quereus/src/core/database-external-changes.ts     # marks ingested rows as remote in the change log
  - packages/quereus/test/database-events.spec.ts
  - packages/quereus-sync/src/metadata/pending-capture.ts      # new: the note and its store
  - packages/quereus-sync/src/metadata/keys.ts                 # the `pc:` keys
  - packages/quereus-sync/src/sync/recover-pending-captures.ts # new: recovery
  - packages/quereus-sync/src/sync/table-names.ts              # new: following a name through renames (`originOfName` moved here)
  - packages/quereus-sync/src/sync/sync-manager-impl.ts        # `create`, `noteTransaction`, `pendingCaptureOf`, `settleNote`, `recordCommitBatch`, `filterCapturableDataEvents`
  - packages/quereus-sync/src/sync/manager.ts                  # `SyncManager.whenCommitsSettled`
  - packages/quereus-sync/src/sync/store-adapter.ts            # `alterationWasUndone`
  - packages/quereus-sync/src/sync/unrecorded-rows.ts          # `externalWriterOf`
  - packages/quereus-sync/src/create-sync-module.ts
  - packages/quereus-sync/test/sync/pending-capture.spec.ts    # new
  - packages/quoomb-web/src/worker/quereus.worker.ts           # `close`
  - packages/quoomb-web/src/__tests__/worker-close.test.ts     # new
  - packages/quereus-sync-client/README.md
  - docs/sync-transactions.md, docs/sync.md, docs/usage-events.md, docs/stability.md, packages/quereus-sync/README.md
repro: verified
severity: data-loss
likelihood: normal-use
difficulty: hard
---

# What was wrong

The engine commits a transaction, and the sync manager records it afterwards on a queue. A process that stopped in between left rows on the device that sync never offered to anyone. The web worker made it worse by closing the metadata store without waiting for the queue.

# What it does now

**At an orderly close.** `whenCommitsSettled()` is part of the `SyncManager` interface. The web worker's `close()` refuses new statements at once, waits for the queue, then closes the metadata store, then the database. The README and `docs/sync.md` give hosts the same order.

**At any other stop.**

1. `db.onBeforeTransactionCommit(listener)` is new in the engine. It runs after the assertions and deferred constraints and before the first connection commits, and the commit waits for it. It gets the net changed row keys and the schema events. A listener that throws fails the commit. A function it returns is told the outcome.
2. The sync manager uses it to write a note, `pc:<sequence>:<part>`, with a disk sync. The batch that records the commit deletes the note.
3. When a sync manager opens, it compares the rows of every note that is left with their records and records the difference, ahead of any new commit.

`docs/sync-transactions.md § Pending captures` describes the rules in full. The four rules from the ticket are in `settleNote` and `withGeneration` (rows without a table go back into the note, with the table's generation), `PendingCaptureStore.load` (sequence numbers only rise), and the outcome function in `noteTransaction` (a commit with nothing to record deletes its note).

The changed row keys come from the engine's change log, because store modules emit their events only while they commit. The log now also marks rows that came from the external ingestion calls.

# Cost of the extra write

Single awaited inserts in a loop, then a final settle. "Before" is the same source without the hook subscribed.

| Store | Inserts × rounds | Before, median per insert | After, median per insert |
|---|---|---|---|
| LevelDB, Windows, NTFS | 400 × 5 | 8.19 ms (7.72 to 9.53) | 11.53 ms (10.78 to 14.05) |
| IndexedDB, headless Edge 159 | 150 × 5 | 1.72 ms (1.48 to 2.84) | 2.28 ms (1.90 to 2.75) |

# Known limits

`docs/sync-transactions.md § Pending captures` lists them all. The ones users are most likely to meet: a recovered change gets a new timestamp, so it can win over a newer edit made elsewhere in between; changes noted for a table whose primary key changed are dropped with a logged error; and notes of failed commits stay until the next start.

## Review findings

**How it was checked.** I read the implement diff first, then the code around it: the commit path, the change log and its merge rules, the event batch, table identity, migration state and the web worker's lifecycle. I also ran a temporary probe (deleted since) of about 40 statement sequences. It compared a run that records normally, a run stopped before recording, and, for most of them, a commit that fails after its note is written. It covered the areas the handoff called untested: index events, most forms of `alter table`, rename chains and swaps, schema changes inside a failed commit, and retries after a failed commit.

**Fixed here**

- **A delete could be lost in recovery.** When one transaction edited a row, renamed the table and then deleted the row, the note listed the key as both written and deleted, and "written" won. If sync had never recorded that row, nothing was sent. `changedRows` in `recover-pending-captures.ts` now keeps the delete. Added one regression test, "is recorded as a delete when the row predates sync…".
- **Examples that would not have worked, or left out the protection.** `docs/sync.md` (two places) and the `quereus-sync-client` README passed a store emitter where `createSyncModule` takes its options. The code comments in `create-sync-module.ts` and `index.ts` imported `LevelDBStore` from the wrong package and left out `getTableSchema`, without which no notes are written. All now match the README of `@quereus/sync`.
- **Three known limits were only in the handoff.** They are now in `docs/sync-transactions.md`.

**Recorded as a tripwire, no ticket**

- Notes assume one running sync manager per metadata store. `NOTE:` at `PendingCaptureStore`.
- The implementer's `NOTE:` at `noteTransaction` (notes of failed commits accumulate until the next start) is adequate as it stands.

**Looked at and left alone**

- The probe found no other difference that loses or falsifies a change. Recovery leaves out steps that cancelled out, such as an index created and dropped again.
- Renaming a table away and back sends an extra `create table`. A normally recorded run does the same, and the `NOTE:` at `MigrationStreamState` already accepts it.
- When a table is renamed while an earlier edit is still being recorded, that recording fails with a logged error, as before. The edit is no longer lost: its note stays and the next start sends it.
- `sync-manager-impl.ts` is 2432 lines (`wc -l`). Recovery already lives in its own file, and the note code left in the class uses its private state, so I did not split it.
- Tests: none cut. Each covers a separate rule. Not probed: rows of a materialized view that opted in to replication, and a store module whose schema changes roll back (none is in this repository, so `undoneAlterations` ran only for the "not undone" answer).

**New tickets:** none. No finding was left that needs one.

**Board:** deleted `tickets/backlog/2-bug-sync-local-write-saved-but-never-sent.md`. It described this same bug, and both things it asked for are done: a supported way to finish recording before closing, and noticing an unrecorded commit at the next start.

**Checks run after the changes:** `yarn test` for all packages (`quereus` 11747, `store` 2213, `sync` 902, no failures), typecheck of all packages, the library build, the `quoomb-web` bundle (not built during implement), `quereus` lint and `docs:check`. Not run: the store-mode logic suite, which passed during implement and which these edits do not reach, the strict engine legs (`test:fork-strict` and the like), and the VS Code extension bundle.
