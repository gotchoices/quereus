---
description: The functions that build JSON turned text that happens to look like JSON into numbers, booleans or structure, and could write into an object passed to them, even a stored column. Text now always goes in as text, and no function changes its arguments.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/functions.md#text-and-json-values
files:
  - packages/quereus/src/func/builtins/json-helpers.ts   # `prepareJsonValue`
  - packages/quereus/src/func/builtins/json.ts   # `json_patch`, `json_insert`, `json_replace`, `json_set`
  - packages/quereus/src/schema/derivation-stamp.ts   # history line of edition 2
  - packages/quereus/test/logic/97-json-function-edge-cases.sqllogic
  - packages/quereus/test/logic/06-builtin_functions.sqllogic
  - packages/quereus/test/optimizer/keys-propagation.spec.ts
  - packages/quereus-store/test/pushdown.spec.ts
  - packages/quereus-store/test/isolated-store.spec.ts
  - docs/functions.md
  - docs/sql-functions.md
repro: verified
difficulty: easy
---

# What changed

- `prepareJsonValue` no longer runs `JSON.parse` on strings. Bigint, blob and non-finite numbers are handled as before. This covers `json_array`, `json_object`, `json_set`, `json_insert`, `json_replace`, `json_group_array` and `json_group_object`.
- `json_set`, `json_insert` and `json_replace` put a deep copy of each value into the document. `json_patch` applies a deep copy of the patch.
- `json_array`, `json_object` and the two aggregates still hold a value by reference. They never write into it, and the comment on `prepareJsonValue` says that a caller which writes must copy.
- `BUILTIN_SEMANTICS_EDITION` stays 2: it was 1 at v6.4.0, so it is already raised for the next release. This ticket is added to its history line.
- `docs/functions.md` has a new section "Text and JSON values" with the rule; `docs/sql-functions.md` points to it. The `value` column of `json_each` / `json_tree` was documented as TEXT and is now documented as what the code declares (ANY).
- The release note is in `.release-notes.pending.md`, which git ignores, so it is only in this checkout. It covers the `json(...)` wrapping, `json_quote`, collecting from `json_each`, values already changed, stored generated columns and peers on different versions.

# Behaviour to check

- `json_array('1.10')` is `["1.10"]`; `json_array(json('1.10'))` is `[1.1]`.
- `update t set doc = json_set('{}', '$.m', other, '$.m.v', 2)` leaves `other` as it was.
- `json_set('{}', '$.m', json('{}'), '$.m.id', id)` gives each row its own `id`.

# Tests

All in `97-json-function-edge-cases.sqllogic`, at its end:

- Text values, literal and from a text column, through all seven functions; a JSON column that holds the string `"9"`; `json(...)`, `->` and `json_extract` keep structure. These were not run against the old code: the run stopped at `06-builtin_functions`, which failed on the same defect (`[1,2]` for the text values).
- Collecting `json_each` over nested values, with and without the `case … json(value)`.
- Arguments are unchanged: a stored column, an object put at `$`, the `json_patch` argument, and the constant shared by all rows. With the parsing fixed but no copies, the first of these failed. The file stops at its first mismatch, so the later ones were not each seen failing. They can only fail on memory tables; the file says so.

Changed expectations: `06-builtin_functions.sqllogic` collects `["1","2"]`. `keys-propagation.spec.ts`, `pushdown.spec.ts` and `isolated-store.spec.ts` (not named in the original ticket, same pattern) read `json(properties)`.

# Validation

`yarn build`, `yarn lint`, `yarn typecheck`, `node scripts/check-docs.mjs` and `yarn test` pass. 55 logic files selected by name, the JSON and aggregate ones among them, pass with `QUEREUS_TEST_STORE=true`; the whole `yarn test:store` was not run.

# Known gaps

- `json_insert` and `json_replace` copy a value even when its path turns out to write nothing. Cost only.
- `json_patch` had no test for a document argument that is a stored column written by the patch; it was already copied before this change.
