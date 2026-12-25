---
description: The functions that build JSON turn text that happens to look like JSON into something else. The text `1.10` is stored as the number 1.1, a 20-digit number loses its last digits and `true` becomes a boolean. An object passed as a value can also be changed by a later path of the same call, which can change a stored column.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/functions.md
files:
  - packages/quereus/src/func/builtins/json-helpers.ts   # `prepareJsonValue` (lines 156-177): `JSON.parse` on every string; `deepCopyJson` (185)
  - packages/quereus/src/func/builtins/json.ts   # its callers: `json_array` 206, `json_object` 220, `json_insert` 292, `json_replace` 334, `json_set` 374, `json_group_array` 447, `json_group_object` 462; `json_patch` 256-264
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (line 32)
  - packages/quereus/test/logic/06-builtin_functions.sqllogic
  - packages/quereus/test/logic/97-json-function-edge-cases.sqllogic
  - packages/quereus/test/optimizer/keys-propagation.spec.ts   # collects the text column `properties`
  - packages/quereus-store/test/pushdown.spec.ts   # the same
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: data-loss
likelihood: common
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

| Call | Today | Expected |
|---|---|---|
| `json_set('{}', '$.a', '1.10')` | `{"a":1.1}` | `{"a":"1.10"}` |
| `json_array('12345678901234567890')` | the last digits change | `["12345678901234567890"]` |
| `json_object('v', '1e5')` | `{"v":100000}` | `{"v":"1e5"}` |
| `json_array('true', 'null', '"hi"')` | `[true,null,"hi"]` | `["true","null","\"hi\""]` |
| `json_array('007')` | `["007"]` | `["007"]` |

A text column of part numbers or version numbers therefore gives JSON of mixed types. If the result is stored, the original text is gone.

```sql
create table orders (id integer primary key, doc json, other json);
insert into orders values (1, json('{}'), json('{"v":1}'));

update orders set doc = json_set('{}', '$.m', other, '$.m.v', 2);
select other from orders;   -- today {"v":2}, expected {"v":1}
```

On a memory table a plain `select json_set('{}', '$.m', other, '$.m.v', 2) from orders` also changes the stored `other`, and a rollback does not undo it. `select json_set('{}', '$.m', json('{}'), '$.m.id', id) from orders` gives every row the last `id`, because the constant `json('{}')` is one object shared by all rows.

# Why

- `prepareJsonValue` runs `JSON.parse` on every string and keeps whatever parses. "Parses as JSON" does not mean "is JSON". A value of type JSON is already held as an object, array or scalar when the function runs, so a string is always text.
- `prepareJsonValue` returns an object by reference. `json_set`, `json_insert` and `json_replace` copy only the document, put the value into it and then write into the value on a later path. The value may be a cell of a stored row or a folded constant.
- `json_patch` puts the `value` of an operation into the document by reference too, so a later operation can write into the patch argument.

# Expected

A text value goes in as a JSON string, whatever it spells. Only a value of type JSON goes in with its structure: the result of `json(...)`, `->`, `json_extract` of a container, or a JSON column. No function changes its arguments. SQLite does the same.

# Direction

- `prepareJsonValue`: no parsing. A string is returned as it is. Bigint, blob and the numbers that are not finite stay as they are handled now.
- `json_set`, `json_insert`, `json_replace`: put a copy of the prepared value into the document (`deepCopyJson`).
- `json_patch`: copy the patch before applying it.
- `json_array`, `json_object` and the two aggregates never write into a value, so they need no copy. Copying there would copy the same data once for each level of a nested build.
- State the rule in `docs/functions.md` and `docs/sql-functions.md`.

Keeping the parsed result only when it is an object or array was considered and is not enough. Text such as `[1.10]` would still change, and one text column would still give mixed types.

# What changes for SQL that is right today

This needs a release note.

- **Text that spells an object or array goes in as text.** Wrap it in `json(...)`. This includes a text default for a value: `json_set(doc, '$.tags', coalesce(tags, '[]'))` becomes `json_set(doc, '$.tags', json(coalesce(tags, '[]')))`, where `tags` is a text column. The first argument, the document, still accepts JSON text.
- **`json_quote(x)` around a value** was the way to protect text. Its result is text, so the quotes now stay. Remove it.
- **`json_each` and `json_tree` give a nested object or array in `value` as text.** `json_group_array(value)` over them rebuilt the structure by accident. Write `json_group_array(case when type in ('object', 'array') then json(value) else value end)`.

# Stored data and other peers

- No storage or message format changes. Values that were already changed stay changed.
- **The result of a built-in function changes.** Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line. Without that, a storage module that keeps derivation stamps reuses the old rows of a materialized view whose body calls one of these functions.
- `@quereus/store` keeps no stamps. Such a view there keeps its old rows until `refresh materialized view`, or until `bug-the-key-value-store-keeps-view-rows-an-older-engine-computed` is done. A stored generated column keeps its value until the row is written again. Both belong in the release note.
- Two peers on different versions compute different values from the same statement, when a text value looks like JSON.

# Tests

- `97-json-function-edge-cases.sqllogic`: each function with `'1.10'`, a 20-digit number, `'true'`, `'null'`, `'"hi"'` and `'[1.10]'`; the same from a text column; the same from a JSON column that holds the string `"9"`, which stays a string; `json(...)` around each to get the structure. The first call of the table above fails today.
- The same file, on a memory table: the `update` above leaves `other` alone; the `select` leaves it alone; the shared constant gives each row its own `id`; `json_insert` and `json_replace` alike; an object put at `$` and written into by a later path; the `json_patch` argument is unchanged. These have to use memory tables: the store reads a fresh copy of each row, so there they can pass without the change.
- The same file: collecting the rows of `json_each` over a nested array, with and without the `case` above.
- `06-builtin_functions.sqllogic`: the text values `'1'` and `'2'` now collect to `["1","2"]`.
- `keys-propagation.spec.ts` and `pushdown.spec.ts` collect the text column `properties` of a plan and read it as structure. They need `json(properties)`.
