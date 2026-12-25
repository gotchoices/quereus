---
description: Three faults of the isolation layer: a new row with NULL in its key cannot be changed or deleted in its own transaction, a failed statement after savepoints are released out of order discards everything the transaction did to a table, and large transactions on a table with a unique column get slower with every row.
architecture: docs/design-isolation-layer.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: data-loss
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A transaction on an isolated table loses edits, or slows down with its size

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Inside a transaction, a new row with NULL in its key cannot be deleted or changed. | Isolated tables whose key may be NULL, which includes tables made without a key. | small |
| After savepoints are released out of order, one failed statement discards all of the transaction's changes to a table, and the commit still succeeds. | Programs with nested savepoints. | small |
| Large transactions get slower with every row on persistent tables with a unique column. | Loading thousands of rows in one transaction. | medium |

**Where to look:** packages/quereus-isolation/src (overlay keys, savepoints, the unique check against the overlay). This names the area; the cause was not traced here.

**Beside it:** `implement/bug-every-write-to-an-isolated-table-leaves-a-connection-behind`, `backlog/feat-isolation-overlay-fast-paths`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
