---
description: The `like` and `glob` wildcards now match any character, line breaks included, so searches over multi-line text find every matching row, as SQLite does.
architecture: docs/functions.md
files:
  - packages/quereus/src/util/patterns.ts
  - packages/quereus/test/patterns.spec.ts
  - docs/functions.md
---

# What changed

`compileLike` and `compileGlob` in `util/patterns.ts` now compile their regular expressions with the flags `su` instead of `u`. Without `s`, JavaScript's `.` skips `\n`, `\r`, U+2028 and U+2029, so `%`, `_`, `*` and `?` stopped at a line break. The `LIKE` operator and the `like()` / `glob()` functions all use these two functions, so one change covers them.

# Behaviour

- `'a\nb' like '%b%'` is true, and `not like` now excludes that row.
- `_` and `?` match one code point, so `\r\n` counts as two characters: `like 'a__b'` matches `'a\r\nb'`, `like 'a_b'` does not.
- A pattern still has to match the whole text, not one line of it: `'a\n' like 'a'` is false.

# Testing

Rows added to the existing case tables in `test/patterns.spec.ts`; no new test block:

- LIKE: `%` and `_` across `\n`, `__` across `\r\n`, `_` across U+2028, and no match for `a` against `'a\n'`.
- GLOB: `*` and `?` across `\n`, `??` across `\r\n`, `?` across U+2028.

`yarn workspace @quereus/quereus run test`: 11471 passing, 23 pending, no failures. `yarn workspace @quereus/quereus run lint` reported no errors. The LevelDB store run (`yarn test:store`) was not run; the change is in matching code that does not depend on storage.

# Review findings

No review pass: the implement ticket carried `review: skip`. Nothing was left undone.
