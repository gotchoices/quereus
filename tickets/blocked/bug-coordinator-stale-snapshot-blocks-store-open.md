description: If the sync server's newest cloud backup of a database cannot be read (for example after an upgrade that changed the backup format), that database stays closed until someone moves the backup out of the way. Decide whether the server should get past it by itself.
architecture: docs/sync.md#snapshot-wire-format-version
files:
  - packages/sync-coordinator/src/service/coordinator-service.ts   # restoreFromS3, loadSnapshot
  - packages/sync-coordinator/src/service/s3-snapshot-store.ts     # downloadLatestSnapshot
  - packages/quereus-sync/src/sync/snapshot-stream.ts              # applySnapshotStream: the format check that throws
  - packages/sync-coordinator/test/_fake-bucket.ts                 # in-memory bucket for a test
  - docs/sync.md                                                   # § Snapshot wire-format version: the operator note
difficulty: medium
repro: static
severity: edge-case
likelihood: unusual
needs: decision
question: When the newest backup of a database cannot be read, should the server keep the database closed or continue from older data?
options:
  - A: Keep it closed, and name the backup object to move on the server's console instead of only in the debug log. → implement
  - B: Set the unreadable backup aside and restore from the newest readable one plus the later change batches. → implement
recommend: A — B can silently lose changes that only the unreadable backup held.
if-nothing: The database stays closed until an operator moves the object; the reason shows only with debug logging on.
reversible: yes — either choice changes only the restore step.
confidence: low — it weighs an outage after an upgrade against possible silent data loss.
checked: 2026-12-30
----
Blocked category: the specification is silent. `docs/sync.md` § Snapshot wire-format version describes what happens and leaves the policy open. Choosing an option unblocks this.

## What happens

The sync server keeps full backups ("snapshots") of each database in cloud object storage, plus the change batches uploaded since. When it has no local copy, it loads the newest snapshot and replays the later batches. A snapshot carries a format stamp, and a build that does not know the stamp refuses to load it. The refusal ends the restore, so the database does not open, and every further attempt fails the same way.

This recurs at each change of the format, for every database whose local copy has been removed. A damaged object (cut-short upload, invalid JSON) has the same effect.

Until `bug-after-a-failed-restore-the-sync-server-opens-an-empty-database-as-complete` landed (2026-12-30), only the first attempt failed. The second one served the database empty, and the next snapshot of that empty copy became the newest. Now the database stays closed, clients get the temporary error `STORE_UNAVAILABLE` and keep retrying, and the server's debug log names the object key.

Since `bug-the-sync-server-deletes-its-copy-although-an-upload-failed` (2026-12-30) the same object also affects a server that still has its local copy. After a restart it serves the database and uploads batches, but uploads no snapshot of it and never deletes the folder until the object is moved, because it first merges the bucket's state into the copy. Both options cover that case through `loadFromBucket`, which the restore and the merge share. Before that change, the next snapshot of the local copy simply became the newest one.

## Option A: keep it closed

Behaviour stays as it is. The one change is where the operator learns of it. All of the server's logging goes through the `debug` library and is off by default, so an operator sees clients retrying and no reason. Print one line per database to the console with the object key and a pointer to the operator note.

The manual way out is in `docs/sync.md`: move the object out of `…/snapshots/`; the server then restores from the next older snapshot, or from all batches when none is left.

## Option B: continue from older data

Move the unreadable object to a sibling prefix (kept for investigation, no longer listed as a snapshot), then try the next older one. When none is readable, replay every batch from the start. Batches are never deleted, so this rebuilds everything that was uploaded as a batch.

What it can lose: a change whose batch upload failed, and everything from before cloud storage was configured, if only the unreadable snapshot held it. Nothing would show that it is missing, and the next snapshot would be made without it. `bug-the-sync-server-deletes-its-copy-although-an-upload-failed` makes snapshots the only cloud copy of such changes on purpose, which makes this more likely.

Only an object that was downloaded and cannot be read counts. A failed download must still end the restore.

## Rejected

Log it and continue with an empty database. The next snapshot would then replace the unreadable one with an almost empty copy, which is the fault that was just fixed.


## When this is fixed

The README of `packages/sync-coordinator` lists this fault under "S3 Durable Storage (Optional)"; remove or correct that entry. The `NOTE:` at `parseS3ConfigFromEnv` (`packages/sync-coordinator/src/service/s3-config.ts`) names this ticket as one of two reasons why the stock server does not read the `S3_*` variables. If the other one is fixed too, decide whether to connect them.
