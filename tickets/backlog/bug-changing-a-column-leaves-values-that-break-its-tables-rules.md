---
description: Making a column required fills the empty cells with a default that nobody checks against the foreign keys and checks of the table, and changing a column's type leaves computed columns with their old values.
architecture: docs/sql-alter.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Changing a column leaves values that break the rules of its table

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Making a column required fills empty cells with a default that breaks a foreign key or a check, and later queries trust the broken rule. | A default that points to no parent, or that fails the check. | small |
| Changing the type of a column leaves computed columns that read it with their old values. | Stored computed columns. | medium |

**Where to look:** packages/quereus/src/schema and src/vtab (alter column), the store modules' own alter paths. This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
