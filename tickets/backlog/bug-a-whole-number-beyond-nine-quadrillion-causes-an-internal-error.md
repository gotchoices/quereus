---
description: A whole number too large for a JavaScript number is a `bigint`. In a column default, inside `over (…)`, and in the message for a row that breaks an assertion, it is put through `JSON.stringify`, which throws.
architecture: docs/types.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: crash
likelihood: rare
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A whole number beyond nine quadrillion causes an internal error

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Whole numbers beyond about 9 quadrillion in a column default, inside `over (…)`, or in a row that breaks an assertion cause an internal error. A stored table with such a default cannot be opened again. | People who write such a number. | small |

**Where to look:** `JSON.stringify` of a literal or a row, in packages/quereus/src/planner/building/select-window.ts (l.309), packages/quereus/src/core/database-assertions.ts (l.571) and packages/quereus/src/emit/ast-stringify.ts (l.1524); search for others. This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
