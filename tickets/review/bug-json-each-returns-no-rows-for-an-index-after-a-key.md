---
description: `json_each` and `json_tree` returned no rows and no error for a path such as `$.items[0]`, `$[0][1]` or `$."a b"`. They now read the same paths as `json_extract` and raise an error for one they cannot read.
architecture: docs/functions.md
files:
  - packages/quereus/src/func/builtins/json-tvf.ts   # `resolveStartNode`, used by both functions
  - packages/quereus/src/func/builtins/json-helpers.ts   # `readJsonSteps` added, `evaluateJsonPathBasic` removed
  - packages/quereus/src/schema/derivation-stamp.ts   # history line only
  - packages/quereus/test/logic/94-tvf-edge-cases.sqllogic   # section "Root paths"
  - docs/functions.md   # JSON path syntax; § JSON Table-Valued Functions
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

# What changed

- `evaluateJsonPathBasic`, the second reader of paths, is gone. `resolveStartNode` in `json-tvf.ts` reads the document and the path for both functions: `parseJsonPath` splits the path and the new `readJsonSteps` walks the steps with the same own-property and container-kind checks that `resolveJsonPathForModify` uses.
- A path that `parseJsonPath` refuses raises `Invalid JSON path provided to json_each: a.b` (or `json_tree`).
- An absent, NULL or empty path still means the whole document. A path that leads nowhere gives no rows.
- `BUILTIN_SEMANTICS_EDITION` stays 2, already raised since v6.4.0; this ticket is on its history line.
- The release note entry is in `.release-notes.pending.md`, which git does not track.

# Points to check

- **A path that is not text is now an error too** (`json_each(doc, 5)`). It used to be ignored, so the call walked the whole document. The ticket did not name this case; I read it as "a path that cannot be read is an error". The scalar JSON functions do not raise for it.
- The error is raised only when a row is asked for, and only after the document has been read, so an unreadable document is reported first. An outer table without rows never reports a bad path.
- `parseJsonPath` is lenient in places, and both functions now share that: a path without the leading `$` (`.a`), `[ 1 ]` and `[1x]` are accepted. The ticket asks not to carry over spaces around an index; spaces outside the brackets are refused, those inside are accepted because `json_extract` accepts them.
- `readJsonSteps` and the loop in `resolveJsonPathForModify` both walk steps. They stay separate because the second one also creates levels and returns the parent.
- `fullkey` and `path` still leave out the path given; the document now says so.

# Tests added (`94-tvf-edge-cases.sqllogic`)

- `$.a[0]`, `$[0][1]`, `$.items[0].parts`, `$."a b"`, `$."x[0]"`, `$.""`: the same path through `json_extract`, `json_each` and `json_tree`, so the readers cannot drift apart.
- A path to a scalar and to a JSON null: one row each.
- Missing key, index past the end, step into the wrong kind of container, into a scalar and into null, and an inherited property (`$.toString`): no rows.
- NULL, `''` and `$`: the whole document.
- `a.b`, `$.a[`, `$."a` and `5`: the error, with function name and path.
- The lateral join of the original report keeps its outer rows.

# Validation

All 477 spec files of `packages/quereus` pass, run as four groups that together cover the whole suite. `yarn workspace @quereus/quereus run lint` passes. `94-tvf-edge-cases` and `97-json-function-edge-cases` also pass in store mode. Not run: the full store leg and the suites of the other packages; a search found no use of `json_each` or `json_tree` in their TypeScript, SQL or JSON files.
