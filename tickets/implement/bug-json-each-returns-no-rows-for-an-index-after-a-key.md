---
description: `json_each` and `json_tree` return no rows and no error for a path such as `$.items[0]`, `$[0][1]` or `$."a b"`. `json_extract` finds the value for the same path.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them, bug-json-set-drops-a-write-when-a-parent-level-is-missing
architecture: docs/functions.md
files:
  - packages/quereus/src/func/builtins/json-tvf.ts   # 55-64 (`json_each`) and 165-170 (`json_tree`)
  - packages/quereus/src/func/builtins/json-helpers.ts   # `evaluateJsonPathBasic` (230-256), a second reader of paths; `resolveJsonPathForModify` (53-142), the one all other functions use
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (line 32)
  - packages/quereus/test/logic/94-tvf-edge-cases.sqllogic
  - docs/functions.md   # 359 and 455-457
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
select value from json_each('{"a":[[1,2]]}', '$.a[0]');   -- today no rows, expected 1 and 2
select json_extract('{"a":[[1,2]]}', '$.a[0]');           -- [1,2]
```

In a lateral join the rows of the outer table disappear with them:

```sql
create table orders (id integer primary key, doc json);
insert into orders values (1, json('{"shipments":[{"parts":["bolt","nut"]}]}'));
select o.id, p.value
from orders o cross join lateral json_each(o.doc, '$.shipments[0].parts') p;   -- today no rows
```

# Why

There are two readers of paths. The table functions use `evaluateJsonPathBasic`. It splits the path at each `.` and takes an index only when it is a whole piece, so it looks for a key named `a[0]`. It has no rule for quotes.

# Expected

One syntax for all JSON functions. A path that leads nowhere gives no rows. A path that cannot be read is an error, as an unreadable document already is in these two functions.

# Direction

- Remove `evaluateJsonPathBasic`. Both functions read the path with `parseJsonPath`, which `bug-json-set-drops-a-write-when-a-parent-level-is-missing` adds, and walk its steps.
- The reader being removed finds a key only when the document holds it. Keep that check in the shared walk.
- A path that `parseJsonPath` refuses raises an error that names the function and the path. No rows without a message is what hid this fault.
- No path, NULL or an empty text still means the whole document.

The old reader also took some spellings that no document describes: `a.b` and `$a` without the first dot, `$.a.[0]`, `$.a b` without quotes, and spaces around an index. Do not carry them over. No test and no example uses them, and with the error above their users learn what to change.

# What else changes

- **The result of a built-in function changes.** Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line. A stored view over such a call holds too few rows until it is computed again.
- No storage or message format changes.
- For the release note: the spellings above are now errors. A key that itself holds a bracket, `x[0]`, is written `$."x[0]"`. An empty key is written `$.""`.

# Not covered

- The columns `fullkey` and `path` start at the node the path leads to and leave the path itself out. SQLite includes it.
- `bug-json-each-of-null-yields-a-row` (backlog) changes the lines just above these and is a different fault: what an SQL NULL as the document gives. Either can go first.
- `sample-plugins/json-table` has a reader of its own.

# Tests

- `94-tvf-edge-cases.sqllogic`, for both functions: `$.a[0]`, `$[0][1]`, `$.items[0].parts`, `$."a b"`, `$."x[0]"`; the lateral join above; a path to a scalar and to a JSON null (one row each); a path that leads nowhere (no rows); `a.b`, `$.a[` and `$."a` (errors); NULL and `''` as the path.
- The same paths through `json_extract`, so that both kinds of function stay together.
- `docs/functions.md`: quoted keys, steps in any order, and one sentence that `json_each` and `json_tree` take the same paths and refuse one they cannot read.
