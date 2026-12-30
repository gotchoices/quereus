---
description: `json_each` and `json_tree` returned no rows and no error for a path such as `$.items[0]`, `$[0][1]` or `$."a b"`. They now read the same paths as `json_extract` and raise an error for one they cannot read.
architecture: docs/functions.md
files:
  - packages/quereus/src/func/builtins/json-tvf.ts
  - packages/quereus/src/func/builtins/json-helpers.ts
  - packages/quereus/src/schema/derivation-stamp.ts
  - packages/quereus/test/logic/94-tvf-edge-cases.sqllogic
  - packages/quereus/test/logic/97-json-function-edge-cases.sqllogic
  - docs/functions.md
---

# What changed

- The second, weaker path reader (`evaluateJsonPathBasic`) is gone. `resolveStartNode` in `json-tvf.ts` serves both functions, using `parseJsonPath` and the new `readJsonSteps`.
- A path that cannot be read, or that is not text, raises `Invalid JSON path provided to json_each: …` (or `json_tree`). An absent, NULL or empty path means the whole document. A path that leads nowhere gives no rows.

## Review findings

Read: the implement diff, both source files in full, every document that mentions the two functions, and the release note entry.

- **Correctness: nothing found.** One parser now serves all JSON functions. Inherited properties, the wrong kind of container, scalars and null on the way all end the walk. The error for a path that is not text is right: ignoring it returned the whole document. The release note lists it and the spellings now refused.
- **Structure: nothing to change.** `readJsonSteps` and the loop in `resolveJsonPathForModify` share their two step helpers; the second also creates levels and returns the parent, so merging them would add branches without removing a rule.
- **Docs, fixed.** `docs/functions.md` said a key that holds a double quote cannot be written. `$.a"b` works (checked by running it); only a key that starts with one, or that also needs quotes, cannot be written.
- **Tests, fixed.** Twenty statements that each repeated the whole document, for paths to a scalar or to nowhere, are now one table of ten paths read once by each function. The paths that give rows stand beside those that do not, so an empty result cannot pass by accident. The header of the 97 spec still named the removed function.
- **Filed:** `bug-json-tree-fullkey-does-not-quote-special-keys` (backlog). `fullkey` does not quote keys, so two nodes can have the same one. Older than this ticket, at a different site.
- **Already tracked:** a SQL NULL document gives one row (`bug-json-each-of-null-yields-a-row`). Unchanged here.
- **Tripwires:** none; the walk costs one step per path segment and keeps no state.
- **Error handling and resources:** the error is raised when the first row is asked for, as for an unreadable document. Nothing is held open.

Validation after the review edits: the full `packages/quereus` suite (11793 passing, 23 pending, 0 failing) and its lint pass; specs 94 and 97 also pass in store mode. Not run: the full store leg and the suites of the other packages.
