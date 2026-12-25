---
description: The sync server never deletes old backups, and beyond 1,000 of them it restores from an old one. It can delete a database that a client is just opening again, and at its limit of open databases it refuses one of two clients that connect at once.
architecture: docs/sync-coordinator.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: data-loss
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# The sync server keeps old backups for ever and mishandles databases at its limits

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Old backups are never deleted, and beyond 1,000 of them a restore takes an old one. | Running the server for long. | small |
| The server can delete a database that a client is just opening again. | A short time window. | small |
| At the limit of open databases, one of two clients that connect at once is refused. A second try works. | A server at its limit. | small |

**Where to look:** packages/sync-coordinator/src/service (s3-snapshot-store.ts: a listing returns at most 1,000 names a page; store-manager.ts). This names the area; the cause was not traced here.

**Beside it:** `implement/bug-the-sync-server-deletes-its-copy-although-an-upload-failed`, `implement/bug-after-a-failed-restore-the-sync-server-opens-an-empty-database-as-complete`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
