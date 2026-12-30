---
description: `json_set` with a path of two or more levels returned the document unchanged when a level before the last was missing, so an update that used it lost the write and reported success. It now creates the missing levels.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them, bug-json-functions-change-text-that-looks-like-json
architecture: docs/functions.md
files:
  - packages/quereus/src/func/builtins/json-helpers.ts   # `parseJsonPath`, `resolveJsonPathForModify`, `writeJsonMember`
  - packages/quereus/src/func/builtins/json.ts   # `json_set`, `json_insert`, `json_replace` write through `writeJsonMember`
  - packages/quereus/src/schema/derivation-stamp.ts   # history line of edition 2
  - packages/quereus/test/logic/97-json-function-edge-cases.sqllogic
  - docs/functions.md   # § Mutation
  - docs/sql-functions.md
repro: verified
severity: data-loss
likelihood: normal-use
difficulty: easy
---

# What changed

- `parseJsonPath` splits the whole path into steps (a string is a key, a number is an index) before anything is touched, and returns null when any part cannot be read. It accepts the syntax accepted before, including a path without the leading `$` and an index such as `[ 1 ]` or `[1x]`.
- `resolveJsonPathForModify` walks the steps. With `createParents`, which only `json_set` passes, a missing level becomes `[]` before an index and `{}` before a key. A missing element in the middle of a path fills the gap with nulls.
- A step that meets a scalar, a JSON null or a container of the other kind now returns null. Before, it returned a place the callers could not write to; the result for them is the same.
- `writeJsonMember` is the one place that writes a member. It replaces the separate branches in `json_set` and `json_replace`, and the object assignment in `json_insert`.
- `BUILTIN_SEMANTICS_EDITION` stays 2, already raised since v6.4.0; this ticket's name is on its history line.
- `docs/functions.md` states the rules and the difference from SQLite's `json_insert`. The release note is in `.release-notes.pending.md`, which git ignores, so it exists only in this checkout.

# One change beyond the ticket

The walk reads only a document's own keys. The old one followed inherited properties: read from the old source, `json_set('{}', '$.__proto__.x', 1)` wrote into the `Object.prototype` of the whole process, and `json_type('{}', '$.constructor')` found a function. This matters more once levels are created, and `bug-json-each-returns-no-rows-for-an-index-after-a-key` asks for the same check in the shared walk. The old behaviour was not run.

# Tests

All in `97-json-function-edge-cases.sqllogic`:

- The two cases that expected the lost write now expect the levels.
- Arrays and objects by the kind of the next step, a quoted key, and null padding in the middle of a path.
- Two paths in one call that share a created level.
- A scalar, a JSON null, an array under a key and an object under an index stay as they are.
- A path that breaks off creates no level.
- `json_insert` and `json_replace` create no level.
- `__proto__` is an ordinary key, and inherited names are missing.
- The `update` from the report.
- A JSON column inserted by one path keeps its stored content when a later path creates levels below it (memory table).

# Known gaps

- A very large index fills memory: `json_set('[]', '$[1000000000]', 1)` pads that many nulls. The last step always did this; a step in the middle now does too. There is no limit.
- `json_object` and `json_group_object` assign keys directly, so by reading, a `__proto__` key given to them is still lost when its value is an object. Not touched here.

# Validation

- All tests of every workspace pass, 11793 of them in `packages/quereus`.
- `tsc -b tsconfig.build.json`, `yarn typecheck`, the `packages/quereus` lint (the only real one), `check-docs.mjs` and `yarn test:scripts` pass.
- With `QUEREUS_TEST_STORE=true`, the logic files matching `json`, `06-builtin`, `24-builtin` or `aggregate` pass (25 tests).
- Not run: the rest of `yarn test:store`, and the bundling of the three apps in `yarn build`.
