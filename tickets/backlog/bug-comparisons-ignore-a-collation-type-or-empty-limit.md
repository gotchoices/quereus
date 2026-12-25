---
description: Five comparisons give a wrong answer: `not between` with a NULL limit, a count per row over columns of different types, a join on a bare text column, a JSON value that changes from 1 to true, and a `collate` on the value side.
architecture: docs/types-collations.md, docs/sql-select.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Comparisons that ignore a collation, a type or an empty limit

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| `not between` leaves out rows when one limit is NULL, and a check with `between` accepts rows it should refuse. | Optional limits in the data. | small |
| A count for each row shows the row twice and splits its count. | Rows linked by columns of different types or collations. | small |
| A join on a bare text column counts any text as true, even `'0'`. `where` gives the right answer. | Yes and no stored as text. | small |
| Changing a JSON value from 1 to true counts as no change, so views and watchers keep the old value. | JSON or mixed-type columns. | small |
| A `collate` on the value side of a comparison is ignored in one check, and matching rows are lost. | Writing it there on a column that also has declared limits. | small |

**Where to look:** packages/quereus/src/runtime/emit (between, join conditions), src/util (comparison), src/planner (decorrelation, value ranges). This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
