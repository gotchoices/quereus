---
description: A question mark in a `like` pattern is not taken as a question mark, so `like '%?'` is true for nearly every text and a delete with it removes rows it should keep. SQLite takes it literally. The change that let `like` and `glob` wildcards cross a line break also still has to expire the stored rows of materialized views that use them.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/functions.md
files:
  - packages/quereus/src/util/patterns.ts   # `compileLike`: the escape list (line 67) has no `?`
  - packages/quereus/test/patterns.spec.ts   # the `simpleLike` case table
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (line 32)
  - packages/quereus/test/logic/06.1.3-like-glob-edges.sqllogic
  - docs/functions.md   # the `like(pattern, string)` row
repro: read in the source at v6.4.0 (6.3.0 is the same); the engine was not run.
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-text-search-never-matches-a-value-of-more-than-one-line`, 2026-12-23).

**This is the remaining part of a ticket that was extended while it was being worked.** The original report, that `%`, `_`, `*` and `?` stop at a line break, went on under the same slug to `implement/` and then `complete/`: both expressions are compiled with `'su'`, and the case tables and `docs/functions.md` cover it. That work did not include the question mark or the edition below. If the two copies of the slug have to be told apart, rename this one (for example `bug-a-question-mark-in-a-like-pattern-is-not-literal`) and update the tickets that name it; do not delete it as a stale copy.

# Why

`compileLike` escapes the characters that have a meaning in a regular expression (line 67, `/[.*+^${}()|[\]\\]/g`), and `?` is missing from that list. In the compiled expression it makes the character before it optional: `'%?'` becomes `^.*?$`, which matches any text, and `'what?'` becomes `^what?$`, which matches `wha` and `what` and not `what?`. A pattern that starts with `?` is an invalid expression, which `compileLike` turns into "matches nothing". `compileGlob` has its own list and handles `?` as its wildcard, so `glob` is not affected.

# Expected

| Expression | Today | Expected (SQLite) |
|---|---|---|
| `'plain' like '%?'` | true | false |
| `'what?' like 'what?'` | false | true |
| `'wha' like 'what?'` | true | false |
| `'?abc' like '?abc%'` | false | true |
| `'plain' not like '%?%'` | false | true |

In a `like` pattern only `%` and `_` are wildcards. Every other character matches itself.

# Direction

Add `?` to the escape list of `compileLike`. State the rule in the `like` row of `docs/functions.md` (line 123).

Raise `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and add this ticket to its history line. It stands for this and for the `s` flag, which went in without raising it: both change the result of a built-in function over the same rows, so a maintained table whose body uses `like` or `glob` must be derived again and not adopted. One rise per release is enough for all changes of this kind. The store module's own reopen does not compare the edition (`tryAdoptPreExistingBacking` in `schema/manager.ts` trusts its shutdown record), so there such a view keeps its old rows until `refresh materialized view`. Rows a CHECK or a generated column with such a pattern has already let in or computed stay as they are.

Tests: the rows above in `simpleLike`; a loop over every ASCII punctuation character except `%` and `_` that asserts it matches itself and not a neighbour, which would have found this one; in `06.1.3`, a constant pattern, a pattern from a column, `not like`, the function form `like(pattern, text)`, and a `delete … where note like '%?'` that keeps the other rows.
