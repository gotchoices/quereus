---
description: A question mark in a `like` pattern was not taken as a question mark, so such patterns matched the wrong texts. It now matches only itself, as in SQLite.
architecture: docs/functions.md
files:
  - packages/quereus/src/util/patterns.ts   # `compileLike`: `?` added to the escape list
  - packages/quereus/test/patterns.spec.ts
  - packages/quereus/test/logic/06.1.3-like-glob-edges.sqllogic
  - packages/quereus/src/schema/derivation-stamp.ts   # history line 2 only
  - docs/functions.md   # the `like(pattern, string)` row
difficulty: easy
repro: verified
---

# What changed

`compileLike` escapes the characters that have a meaning in a regular expression, and `?` was missing from that list. It is now included, so in a `like` pattern only `%` and `_` are wildcards. The `like` operator (constant and per-row patterns) and the `like()` function both go through this function. `compileGlob`, where `?` is a wildcard, is unchanged.

`BUILTIN_SEMANTICS_EDITION` stays 2: the newest release tag is still v6.4.0, which shipped with 1. This ticket's name was added to history line 2. `docs/functions.md` states the rule.

# Tests added

- `patterns.spec.ts`, five rows in the `simpleLike semantics` table: `?` at the start, after `%`, and at the end of a pattern, with matching and non-matching texts.
- `patterns.spec.ts`, one loop over all 30 ASCII punctuation characters other than `%` and `_`: each matches itself, alone and between letters, and nothing else. This catches any other character missing from the escape list.
- `06.1.3-like-glob-edges.sqllogic`, table `like_q`: constant pattern, pattern from a column, `not like`, the function form, and a `delete` that must remove only the row containing `?`.

# Validation

`yarn workspace @quereus/quereus run test` (11799 passing, 23 pending) and `run lint` pass. `yarn test:store` and the other packages' tests were not run.

# Known limits

- `like` has no `escape` clause, so `%` and `_` cannot be written as literals. This was so before.
- Rows that a check or a generated column with such a pattern already let in or computed stay as they are.
- `bug-like-and-glob-with-many-wildcards-take-exponential-time` will replace the regular expressions in this file; the tests here also cover that rewrite.
