---
description: A program that watches a query is not told of some changes: those in other rows of a ranked, limited or outer-joined query, and those of a row whose key was spelled differently.
architecture: docs/change-scope.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A watch misses changes

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| A watch on a ranked, limited or outer-joined query misses changes in other rows. | Programs that watch such queries. | small |
| A watch on one row misses its change when the key was spelled differently. | Case-insensitive or duration keys. | small |

**Where to look:** packages/quereus/src/planner/analysis (change scope), the matching of changed keys to a watch. This names the area; the cause was not traced here.

**Beside it:** `fix/bug-change-scope-lists-every-column-of-a-derived-table-the-statement-does-not-use`, `implement/bug-watching-a-table-stops-after-its-statistics-are-collected`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
