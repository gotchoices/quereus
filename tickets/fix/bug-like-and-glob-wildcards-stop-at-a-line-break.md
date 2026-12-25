---
description: A `like` pattern gives wrong answers in two cases. A wildcard never crosses a line break, so `'a\nb' like '%b%'` is false and a search misses every text with two paragraphs (`glob` does the same). And a question mark in a `like` pattern is not taken as a question mark, so `like '%?'` is true for nearly every text and a delete with it removes rows it should keep. SQLite answers both as expected.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/functions.md
files:
  - packages/quereus/src/util/patterns.ts   # `compileLike` and `compileGlob`: `new RegExp(..., 'u')`, no `s` flag
  - packages/quereus/test/patterns.spec.ts   # the `simpleLike` and `simpleGlob` case tables
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (line 32)
  - packages/quereus/test/logic/06.1.3-like-glob-edges.sqllogic
  - docs/functions.md   # the `like(pattern, string)` row: "`%` = any chars, `_` = one char"
repro: read in the source at v6.4.0 (6.3.0 is the same); the two regular expressions were run in Node, the engine was not.
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-text-search-never-matches-a-value-of-more-than-one-line`, 2026-12-23).

# Why

`compileLike` turns `%` into `.*` and `_` into `.`, anchors the result with `^…$` and compiles it with the `u` flag alone. In JavaScript `.` does not match a line terminator (`\n`, `\r`, U+2028, U+2029) without the `s` flag. A value with a line break in it therefore fails `like '%word%'` whichever line the word is on. `compileGlob` does the same with `*` and `?`.

In Node: `/^.*b.*$/u.test('a\nb')` is false and `/^.*b.*$/su.test('a\nb')` is true.

`docs/functions.md` says `%` is any characters and `_` is one character, with no exception for line breaks.

A question mark has the same cause in the same function. `compileLike` escapes the characters that have a meaning in a regular expression (line 67, `/[.*+^${}()|[\]\\]/g`), and `?` is missing from that list. In the compiled expression it makes the character before it optional: `'%?'` becomes `^.*?$`, which matches any text of one line, and `'what?'` becomes `^what?$`, which matches `wha` and `what` and not `what?`. A pattern that starts with `?` is an invalid expression, which `compileLike` turns into "matches nothing". `compileGlob` has its own list and handles `?` as its wildcard, so `glob` is not affected.

# Expected

| Expression | Today | Expected (SQLite) |
|---|---|---|
| `'a\nb' like '%b%'` | false | true |
| `'a\nb' like 'a_b'` | false | true |
| `'a\nb' not like '%b%'` | true | false |
| `glob('*b*', 'a\nb')` | false | true |
| `glob('a?b', 'a\nb')` | false | true |

(`\n` stands for a real line break in the value.)

| Expression | Today | Expected (SQLite) |
|---|---|---|
| `'plain' like '%?'` | true | false |
| `'what?' like 'what?'` | false | true |
| `'wha' like 'what?'` | true | false |
| `'?abc' like '?abc%'` | false | true |
| `'plain' not like '%?%'` | false | true |

In a `like` pattern only `%` and `_` are wildcards. Every other character matches itself.

# Direction

Compile both with `'su'`. The other places a `.` can appear in either expression are escaped literals, so the flag changes the wildcards only. Without the `m` flag, `^` and `$` already mean the ends of the text. Add the rows above to the two case tables, with `\r\n` and U+2028.

Check whether anything reasons about a `like` pattern without going through these two functions, such as a prefix range derived from `'abc%'`, and whether it can disagree for a value with a line break. That was not looked at.

Add `?` to the escape list of `compileLike`. State the rule in the `like` row of `docs/functions.md` (line 123).

Raise `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and add this ticket to its history line. It stands for this and for the `s` flag: both change the result of a built-in function over the same rows, so a maintained table whose body uses `like` or `glob` must be derived again and not adopted. One rise per release is enough for all changes of this kind. The store module's own reopen does not compare the edition (`tryAdoptPreExistingBacking` in `schema/manager.ts` trusts its shutdown record), so there such a view keeps its old rows until `refresh materialized view`. Rows a CHECK or a generated column with such a pattern has already let in or computed stay as they are.

Tests: the rows above in `simpleLike`; a loop over every ASCII punctuation character except `%` and `_` that asserts it matches itself and not a neighbour, which would have found this one; in `06.1.3`, a constant pattern, a pattern from a column, `not like`, the function form `like(pattern, text)`, and a `delete … where note like '%?'` that keeps the other rows.
