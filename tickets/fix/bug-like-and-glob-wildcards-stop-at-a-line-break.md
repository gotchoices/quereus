---
description: A `like` or `glob` pattern never matches a text that has a line break where a wildcard would have to cross it. `'a\nb' like '%b%'` is false, so a search over descriptions misses every one with two paragraphs, and `not like` keeps rows that do contain the word. SQLite answers true.
architecture: docs/functions.md
files:
  - packages/quereus/src/util/patterns.ts   # `compileLike` and `compileGlob`: `new RegExp(..., 'u')`, no `s` flag
  - packages/quereus/test/patterns.spec.ts   # the `simpleLike` and `simpleGlob` case tables
  - docs/functions.md   # the `like(pattern, string)` row: "`%` = any chars, `_` = one char"
repro: read in the source at v6.4.0 (6.3.0 is the same); the two regular expressions were run in Node, the engine was not.
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-text-search-never-matches-a-value-of-more-than-one-line`, 2026-12-23).

# Why

`compileLike` turns `%` into `.*` and `_` into `.`, anchors the result with `^…$` and compiles it with the `u` flag alone. In JavaScript `.` does not match a line terminator (`\n`, `\r`, U+2028, U+2029) without the `s` flag. A value with a line break in it therefore fails `like '%word%'` whichever line the word is on. `compileGlob` does the same with `*` and `?`.

In Node: `/^.*b.*$/u.test('a\nb')` is false and `/^.*b.*$/su.test('a\nb')` is true.

`docs/functions.md` says `%` is any characters and `_` is one character, with no exception for line breaks.

# Expected

| Expression | Today | Expected (SQLite) |
|---|---|---|
| `'a\nb' like '%b%'` | false | true |
| `'a\nb' like 'a_b'` | false | true |
| `'a\nb' not like '%b%'` | true | false |
| `glob('*b*', 'a\nb')` | false | true |
| `glob('a?b', 'a\nb')` | false | true |

(`\n` stands for a real line break in the value.)

# Direction

Compile both with `'su'`. The other places a `.` can appear in either expression are escaped literals, so the flag changes the wildcards only. Without the `m` flag, `^` and `$` already mean the ends of the text. Add the rows above to the two case tables, with `\r\n` and U+2028.

Check whether anything reasons about a `like` pattern without going through these two functions, such as a prefix range derived from `'abc%'`, and whether it can disagree for a value with a line break. That was not looked at.
