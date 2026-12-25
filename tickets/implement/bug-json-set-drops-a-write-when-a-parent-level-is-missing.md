---
description: `json_set` with a path of two or more levels returns the document unchanged when a level before the last is missing. An update that uses it reports success and stores the old document. The documentation says that the levels are created.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them, bug-json-functions-change-text-that-looks-like-json
architecture: docs/functions.md
files:
  - packages/quereus/src/func/builtins/json-helpers.ts   # `resolveJsonPathForModify` (53-142): line 73 returns before the code that creates levels (89-102, 113-130)
  - packages/quereus/src/func/builtins/json.ts   # its callers: `json_set`, `json_insert`, `json_replace`, `json_remove`, `json_extract`, `json_type`, `json_array_length`
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (line 32)
  - packages/quereus/test/logic/97-json-function-edge-cases.sqllogic   # 429-431 and 578-580 expect the lost write
  - docs/functions.md   # 407
  - docs/sql-functions.md   # 172
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: data-loss
likelihood: normal-use
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
select json_set('{}', '$.a.b', 42);           -- today {}, expected {"a":{"b":42}}
select json_set('{}', '$.list[0].name', 'x'); -- today {}, expected {"list":[{"name":"x"}]}

create table orders (id integer primary key, doc json);
insert into orders values (1, json('{}'));
update orders set doc = json_set(doc, '$.address.city', 'Provo');
select doc from orders;                       -- today {}
```

`docs/functions.md` says that `json_set` "creates intermediate nodes".

# Why

`resolveJsonPathForModify` has code that creates a missing level, but the loop returns null at a level that is missing before that code can run. What it can still create is a level in place of an existing value of the wrong kind, and there the conditions never hold either.

# Expected

`json_set` creates the missing levels: an array where the next step is an index, an object where it is a key.

# Direction

- Split the whole path into steps before anything is changed (`parseJsonPath`), with the syntax that is accepted today. A path that cannot be read then changes nothing, and never leaves half of its levels behind.
- `resolveJsonPathForModify` walks the steps. With `createParents`, a missing level becomes `[]` or `{}` by the kind of the next step. A missing array element in the middle of a path fills the gap with nulls, as the last step does today.
- **A value that is there is never replaced.** When a step meets a scalar, a JSON null or a container of the other kind, the path is ignored, as today.
- `json_insert` and `json_replace` still do not create levels. The documentation promises it for `json_set` only. SQLite's `json_insert` does create them; `docs/functions.md` should name the difference.

# Order

`bug-json-functions-change-text-that-looks-like-json` goes first. Both change the lines in `json.ts` that put a value into the document. That ticket puts in a copy of the value. Without the copy, creating levels makes it easier for a second path of the same call to write into a stored column.

`bug-json-each-returns-no-rows-for-an-index-after-a-key` builds on `parseJsonPath` and goes after this one.

# What else changes

- No storage or message format changes. Documents that lost a write stay as they are.
- **The result of a built-in function changes.** Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line.
- Two peers on different versions compute different documents from such a call.
- A program that relied on the call doing nothing now gets the level. This belongs in the release note.

# Tests

In `97-json-function-edge-cases.sqllogic`:

- The two cases that expect the lost write now expect the levels.
- `'$.a[1].b."c.d"'` on `{}`; `json_set('[1]', '$[2].a', 'x')` gives `[1,null,{"a":"x"}]`.
- Two paths in one call that share a level the first one creates.
- A scalar, a JSON null, an array under a key step and an object under an index step stay as they are.
- A path that breaks off (`'$.a.b['`, `'$.a."b'`) leaves the document exactly as it was, with no level created.
- `json_insert` and `json_replace` with a missing level still change nothing.
- The `update` above. On a memory table, a JSON column given as the value keeps its content when a later path of the call writes below it.
