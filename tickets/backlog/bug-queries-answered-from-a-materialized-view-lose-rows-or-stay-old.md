---
description: When a query is answered from a materialized view and not from its table, it can lose rows or read the wrong column, and a prepared query keeps reading a view that has been dropped.
architecture: docs/mv-query-rewrite.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Queries answered from a materialized view lose rows or stay old

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| A subquery that depends on the outer row returns wrong or missing rows when it is answered from a materialized view. | A filtered materialized view and a column name that both tables share. | small |
| After a materialized view with a range filter is made, wider queries can lose rows. | Such a view on a case-insensitive or duration column, or with quoted number limits. | small |
| A prepared query keeps reading a materialized view after the view is dropped or detached. | Programs that keep queries prepared while the views change. | small |

**Where to look:** packages/quereus/src/planner (materialized-view rewrite), the dependencies a prepared statement records. This names the area; the cause was not traced here.

**Beside it:** `backlog/debt-mv-join-rewrite-ignores-body-where`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
