---
description: An insert, update or delete through a view, a union view or a chain of named queries can change a row the view does not show, write a different column, or ignore a clause, and still report success.
architecture: docs/view-updateability.md
difficulty: hard
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Writes through a view change the wrong row or column

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| An upsert through a view changes the wrong column, or a row the view hides. | `on conflict do update` on a view with renamed columns or a filter. | medium |
| A delete or update through a named query that reads another named query changes every row, or none. | Such a chain with a subquery that refers back to the row. | medium |
| Adding a row through a join view ignores the other conditions of the join, so the row is stored but the view never shows it. | A join view with an extra condition in its `on`. | medium |
| Copying a value from a parent through a self-joined view copies the value of the row itself. | Self-joined views where only one side has an alias. | small |
| A lateral join that writes does so for the first row only and reports success. | People who try to write once per row this way. A clear refusal is enough. | small |
| `on conflict` on an insert through a join or union view is ignored, so a duplicate fails with a confusing message. | Upserts through such a view. | small |

**Where to look:** packages/quereus/src/planner/mutation (single-source, join, set-operation and lateral targets), and named queries as a write target. This names the area; the cause was not traced here.

**Beside it:** `implement/bug-deleting-through-a-grouped-join-view-removes-rows-it-does-not-show`, `backlog/bug-join-view-insert-or-ignore-keeps-half-a-row`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
