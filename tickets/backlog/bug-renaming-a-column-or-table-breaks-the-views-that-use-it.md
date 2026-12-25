---
description: A rename rewrites the text of views, checks and assertions. In four cases it rewrites too much or too little: the object fails afterwards, or reads another column without an error.
architecture: docs/sql-alter-rename.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Renaming a column or table breaks the views and assertions that use it

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Renaming a column to a name that another table in the same view or check also has can make the expression read that other table. | Views that use the column without a table name. | medium |
| Renaming a column breaks views and assertions that name it only in `using (…)`. A broken assertion blocks every later write. | Joins with `using`. | medium |
| Renaming a table breaks views and assertions that select `t.*` from it. | `t.*` without an alias. | small |
| Renaming a column also rewrites an `order by` that means a result name, so a view returns other rows or stops working. | A view whose result name equals a stored column's name. | medium |

**Where to look:** packages/quereus/src/schema (the rename rewriters for columns and tables). This names the area; the cause was not traced here.

**Beside it:** `backlog/bug-column-verbs-capture-bare-ref-through-unaskable-source`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
