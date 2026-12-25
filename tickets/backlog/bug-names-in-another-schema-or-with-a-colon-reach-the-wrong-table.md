---
description: With another schema first in `schema_path`, statements that the engine writes for itself act on that schema's table of the same name. After a table change, a repeated statement can write to the wrong column when a table or schema name holds a colon.
architecture: docs/schema.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: data-loss
likelihood: rare
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Names in another schema, or with a colon, reach the wrong table or column

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| With another schema first in the search path, statements that the engine writes for itself act on that schema's table of the same name. A column with its data can be dropped from the wrong table. | One table name in two schemas. | medium |
| After a table change, a repeated statement writes to the wrong column when the table or schema name has a colon. | Names with a colon. The key joins schema and table with one. | small |

**Where to look:** every place in packages/quereus/src that builds SQL text for its own use (qualify the table), and `key.split(':')` in packages/quereus/src/planner/planning-context.ts (l.122) and packages/quereus/src/runtime/emission-context.ts (l.84 and 301). This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
