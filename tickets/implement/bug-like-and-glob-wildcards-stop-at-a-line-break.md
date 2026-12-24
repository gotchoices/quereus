---
description: A `like` or `glob` wildcard refuses to cross a line break, so a search over multi-line text misses rows that contain the word, and `not like` keeps them. Make the wildcards match any character, as documented and as SQLite does.
architecture: docs/functions.md
files:
  - packages/quereus/src/util/patterns.ts   # compileLike (~line 73) and compileGlob (~line 126): the two `new RegExp(..., 'u')` calls
  - packages/quereus/test/patterns.spec.ts   # the `simpleLike semantics` and `simpleGlob semantics` case tables
  - docs/functions.md   # lines 123-124, the `like` and `glob` rows
difficulty: easy
review: skip
repro: verified
---

# Cause

`compileLike` translates `%` to `.*` and `_` to `.`; `compileGlob` does the same for `*` and `?`. Both compile with the `u` flag only, and in JavaScript `.` without the `s` flag does not match the four line terminators (`\n`, `\r`, U+2028, U+2029).

Reproduced through the engine: with rows `a\nb`, `a\r\nb`, `a\u2028b`, `a\u2029b`, `a\rb` and `axb`, each of `s like '%b%'`, `s like 'a_b'`, `s like 'a%'`, `like('%b%', s)`, `glob('*b*', s)`, `glob('a?b', s)` and `glob('a*', s)` returned only `axb`, and `s not like '%b%'` returned the other five.

# Fix

Compile both with `'su'`. The only unescaped `.` in either expression comes from a wildcard, so nothing else changes meaning. Without the `m` flag, `^` and `$` still mean the start and end of the whole text: `'a\n' like 'a'` stays false. A negated GLOB class such as `[^x]` already matches a line break.

`_` and `?` match one code point, so `\r\n` counts as two characters: `'a\r\nb' like 'a_b'` is false and `like 'a__b'` is true, the same as SQLite.

# Nothing else needs to change

- The `LIKE` operator (both the constant-pattern and per-row paths in `runtime/emit/binary.ts`) and the `like()` / `glob()` functions (`func/builtins/string.ts`) all reach these two functions. There is no second matcher.
- No prefix range is derived from a pattern such as `'abc%'`. The constraint extractor passes `LIKE` / `GLOB` through as constraint operators, but no module under `packages/` handles them, so the filter decides every row. The planner's `LIKE` selectivity is a fixed 1/3 that never looks at the pattern.

# TODO

- Change both flags to `'su'` and extend the adjacent `'u' flag` comments to say why `s` is there.
- Add rows to the existing case tables in `test/patterns.spec.ts` (no new test block, no sqllogic file). Order is pattern, text, expected.
  - LIKE: `['%b%', 'a\nb', true]`, `['a_b', 'a\nb', true]`, `['a__b', 'a\r\nb', true]`, `['a_b', 'a\u2028b', true]`, `['a', 'a\n', false]`
  - GLOB: `['*b*', 'a\nb', true]`, `['a?b', 'a\nb', true]`, `['a??b', 'a\r\nb', true]`, `['a?b', 'a\u2028b', true]`
- In `docs/functions.md`, say in the `like` and `glob` rows that the wildcards match line breaks too.
- Run `yarn workspace @quereus/quereus run test` and `yarn workspace @quereus/quereus run lint`.
