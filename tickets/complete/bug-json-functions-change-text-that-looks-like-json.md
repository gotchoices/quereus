---
description: The functions that build JSON turned text that happens to look like JSON into numbers, booleans or structure, and could write into an object passed to them, even a stored column. Text now always goes in as text, and no function changes its arguments.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/functions.md#text-and-json-values
files:
  - packages/quereus/src/func/builtins/json-helpers.ts   # `prepareJsonValue`, `deepCopyJson`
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

- A text value given to `json_array`, `json_object`, `json_set`, `json_insert`, `json_replace`, `json_group_array` or `json_group_object` goes in as a JSON string, whatever it spells. Only a value of type JSON goes in with its structure; wrap JSON text in `json(...)` for that. The document argument still accepts JSON text.
- `json_set`, `json_insert`, `json_replace` and `json_patch` work on deep copies, so none of them writes into an argument, a stored column or a constant shared by all rows.
- The rule is in `docs/functions.md` § Text and JSON values. The release note is in `.release-notes.pending.md`, which git ignores, so it exists only in this checkout.
- `BUILTIN_SEMANTICS_EDITION` stays 2, which is already raised for the next release; this ticket is on its history line.

## Review findings

**Checked**

- The implement diff, then all of `json.ts` and `json-helpers.ts`, for any remaining write into an argument. None: `json_remove` copies its document, the read functions resolve paths without creating parents, and `json_array`, `json_object` and the aggregates only hold references.
- By running queries: bound text and bound objects, date and timespan values, `coalesce` and `case` mixing text with JSON, a `union all` of JSON and text, `json_patch` with `add`, `copy` and a replaced root, and a stored document column that a patch writes to (the handoff's gap: it stays unchanged).
- Every other use of these functions in the packages' sources, tests and docs. No SQL in the sources relied on the parsing. Nothing else in the tests or docs needed changing for the new rule.
- Error handling, types and resource use: nothing found. The change removes a parse and adds no new failure path or resource.

**Found and fixed here (minor)**

- `deepCopyJson` lost a key named `__proto__`, because it assigned the key and so set the prototype. The document argument always had this fault; the new copies extended it to inserted values, which kept the key before. It now builds the copy with `Object.fromEntries`. One case was added to `97-json-function-edge-cases.sqllogic`.
- `docs/functions.md` still gave `key` and `atom` of `json_each` / `json_tree` as TEXT, next to the corrected `value`. Both are declared ANY, and `key` is an integer for arrays.

**Major findings, new tickets:** none; both faults were small and local.

**Tripwires:** none recorded. `json_insert` and `json_replace` copy a value even when the path writes nothing; the cost is one copy of the value given, too small to need a note.

**Tests kept as they are.** They cover the stated rule for each function and the unchanged arguments, without repeating the implementation.

**Validation, all after the fixes**

- `tsc -b tsconfig.build.json`, `yarn typecheck`, the `packages/quereus` lint (the only real one), `check-docs.mjs` and `yarn test:scripts` pass.
- The tests of every workspace pass, 11793 of them in `packages/quereus`.
- With `QUEREUS_TEST_STORE=true`, the logic files matching `json`, `06-builtin` or `aggregate` pass (24 tests).
- Not run: the whole `yarn test:store`, and the bundling of the three apps in `yarn build`.
