---
description: Three valid queries fail with an internal message: sorting by a joined column that is not selected, two table functions over one table, and a counting subquery that uses an outer column twice. A renamed subquery shows its inner column names under `select *`.
architecture: docs/sql-select.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: common
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Valid queries fail with an internal message, or show the wrong column names

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Sorting by a joined column that is not selected can fail with an internal message. Selecting the column avoids it. | Sorting by a parent's name, for example. | medium |
| A query with two table functions over one table can fail with an internal message. | Two `json_each` calls without aliases. | small |
| A valid counting subquery over a join can fail with an internal message. | Using the outer row's column twice inside the subquery. | small |
| `select *` over `(…) as s(x, y)` shows the inner column names. | Renaming columns this way. | small |

**Where to look:** packages/quereus/src/planner/building (select, order by, from), src/planner/nodes (attribute ids of a table function call). This names the area; the cause was not traced here.

**Beside it:** `implement/bug-sorting-by-an-alias-and-an-unselected-column-fails-or-sorts-wrongly`, `implement/bug-a-star-on-a-view-without-an-alias-fails-or-returns-too-many-columns`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
