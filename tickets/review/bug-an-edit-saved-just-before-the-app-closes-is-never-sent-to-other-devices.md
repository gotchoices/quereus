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

# How to try it

The script in the original ticket now prints `new` and `['new']`, both with the metadata store closed first and with `SIGKILL` right after the commit. I ran both on LevelDB.

# Tests added

`packages/quereus/test/database-events.spec.ts`, `Database.onBeforeTransactionCommit`:

| Test | Verifies |
|---|---|
| is awaited before any connection commits, and learns of the commit after its events | position in the commit, and the outcome call |
| names each row the transaction changed, by the table name at commit, and its schema events | the key list across savepoints, a rename, a key change and a drop |
| marks a row only the ingestion seam changed as remote | the `remote` mark |
| fails the commit when a listener throws, and tells the earlier listeners | refusal, and `false` for listeners that had already run |
| reports a commit that fails in a connection | `false` after a storage failure |
| is not called for a rollback or a transaction that changed nothing | when it stays silent |

`packages/quereus-sync/test/sync/pending-capture.spec.ts`. "Interrupted" is a metadata store whose batch write never returns, reopened over the same data:

| Test | Verifies |
|---|---|
| is recorded at the next start (8 cases) | update; insert; delete; new table with rows; update and a later rename; update of a row older than one of its columns; table dropped and created again; table created, filled and dropped |
| is recorded when the database closes with the recording still queued | skipped rows go back into the note |
| leaves no note of rows whose table was dropped before they could be recorded | a retired generation ends the note |
| is recorded for the module that committed, when the commit then failed in another | a failed commit keeps its note, and the next commit does not write over it |
| records nothing for a transaction that was noted and never landed | a note without effect |
| leaves a table alone whose primary key changed, and says so | the documented exception |
| leaves no note of an ordinary commit or a rollback | cleanup |
| writes no note for memory tables, derived rows, or rows from sync | no extra write where nothing is recorded |
| `PendingCaptureStore` splits a large note and reads it back whole | the parts of one sequence number |

`packages/quoomb-web/src/__tests__/worker-close.test.ts`: a write right before `close()` is recorded, a statement after it is refused, and the change is there after a reopen. It needs `fake-indexeddb` as a dev dependency of `quoomb-web`; the version is the one `plugin-indexeddb` already uses.

I checked that the tests can fail. Without notes, 14 of the sync tests fail. Without putting skipped rows back into the note, two fail. Without the wait in `close()`, the worker test fails.

# Checks run

- Tests of every package pass (`quereus` 11747, `store` 2213, `sync` 901, `isolation` 512, `sync-coordinator` 152, and the rest).
- The logic suite in store mode passes, all 419 files.
- Typecheck of every package, lint of `quereus`, the library build (`tsc -b tsconfig.build.json`) and `docs:check` pass.
- Not run: the bundled app builds (`shared-ui`, the VS Code extension, `quoomb-web`), and the strict engine legs (`test:fork-strict` and the like).

# Cost of the extra write

Single awaited inserts in a loop, then a final settle. "Before" is the same source without the hook subscribed.

| Store | Inserts × rounds | Before, median per insert | After, median per insert |
|---|---|---|---|
| LevelDB, Windows, NTFS | 400 × 5 | 8.19 ms (7.72 to 9.53) | 11.53 ms (10.78 to 14.05) |
| IndexedDB, headless Edge 159 | 150 × 5 | 1.72 ms (1.48 to 2.84) | 2.28 ms (1.90 to 2.75) |

# Where to look hardest

- **`SchemaEventReview` and `undoneAlterations`** in `recover-pending-captures.ts` decide from the catalog whether a noted schema event took effect. This is the part with the most branches, and the tests cover the common sequences, not all of them. Index events and an alteration that a failed commit took back have no test here.
- **`tablesOf`** compares a note's rows with two tables when the note's name and its generation point to different ones.
- **`tablesUnderKey`** in the engine lists rows under both tables when a transaction renames a table and creates a new one with the old name, because the change log cannot tell them apart. Harmless for sync, which compares each row, but it is documented public behaviour of the hook.

# Known limits

The docs cover these, except the insert recorded after a failed commit (fifth), the rename that cannot be recovered (seventh) and the statement still running at close (eighth).

- A recovered change gets a new timestamp, so it can win over a newer edit made elsewhere in between. A recovered delete has no old values.
- Changes noted for a table whose primary key changed are dropped with an error in the log.
- `alter table` can write its rows before the commit, and the note comes with the commit. The backlog ticket `bug-rows-a-schema-change-saves-early-skip-the-checks-and-announcements-of-a-commit` is about the same early write.
- Rows that fill a replicated materialized view when it is created are not in the engine's change log, so they are not noted.
- A failed commit always keeps its note, also when no connection was open yet. Such notes add up until the next start (`NOTE:` at `noteTransaction`). If the failed transaction wrote to a row that sync had never recorded, recovery records that row as an insert.
- Recovery is put off to the next start, with a warning, while a transaction is open or a snapshot is partly applied. Rows put back into a note because their table was missing also wait for a later start.
- If changes have been recorded under a table's new name before its lost rename is recovered, the rename cannot be recovered. That is logged as an error.
- A statement still running when the web worker closes can fail its commit, because the note can no longer be written once the metadata store is closed.

# Notes for the board

- `tickets/backlog/2-bug-sync-local-write-saved-but-never-sent.md` describes the same bug and asks for the same two steps. As far as I can see this work covers both. I left the file in place; it can be closed when this review passes.
- `docs/.stability.json` assigns tiers to documents and packages, not to single functions, so it needed no change. `onBeforeTransactionCommit` is listed as Beta in `docs/stability.md`. `whenCommitsSettled` falls under the Experimental tier of `@quereus/sync`.
- The sync metadata version stays 7, messages between devices are unchanged, and `BUILTIN_SEMANTICS_EDITION` is unchanged.
