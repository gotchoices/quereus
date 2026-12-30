---
description: A question mark in a `like` pattern is not taken as a question mark, so `like '%?'` is true for nearly every text and a delete with it removes rows it should keep. It should match only itself, as in SQLite.
architecture: docs/functions.md
files:
  - packages/quereus/src/util/patterns.ts   # `compileLike`: the escape list (line 67) has no `?`
  - packages/quereus/test/patterns.spec.ts   # the `simpleLike semantics` case table
  - packages/quereus/test/logic/06.1.3-like-glob-edges.sqllogic
  - packages/quereus/src/schema/derivation-stamp.ts   # history line 2 in the comment on `BUILTIN_SEMANTICS_EDITION`; the number stays 2
  - docs/functions.md   # the `like(pattern, string)` row, line 123
difficulty: easy
repro: verified
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-text-search-never-matches-a-value-of-more-than-one-line`, 2026-12-23).

# Cause

`compileLike` turns a pattern into a regular expression. It first escapes the characters that have a meaning there (`/[.*+^${}()|[\]\\]/g`), and `?` is missing from the list. An unescaped `?` changes the element before it: `'%?'` becomes `^.*?$`, which matches any text, and `'what?'` becomes `^what?$`, which matches `wha` and `what` but not `what?`. A pattern that starts with `?` is an invalid expression, which `compileLike` logs and turns into "matches nothing".

This is the only place that needs a change. The `like` operator (`runtime/emit/binary.ts`, with a constant pattern and with one computed for each row) and the function `like(pattern, text)` (`func/builtins/string.ts`) both go through `compileLike`. `compileGlob` has its own list, where `?` is a wildcard, and is right.

# Reproduced

Run on 2026-12-30 against the built engine at commit 9eb00ce60:

| Expression | Today | Expected (SQLite) |
|---|---|---|
| `'plain' like '%?'` | true | false |
| `'what?' like 'what?'` | false | true |
| `'wha' like 'what?'` | true | false |
| `'?abc' like '?abc%'` | false | true |
| `'plain' not like '%?%'` | false | true |
| `like('what?', 'what?')` | false | true |

`delete from q where note like '%?'` removed every row whose `note` was not null.

Every ASCII punctuation character except `%` and `_` was tried in the patterns `c`, `ac` and `acb`, against the same text and against texts with the character missing or replaced. Only `?` gave wrong answers. With `?` added to the list, none did.

# The rule

In a `like` pattern only `%` and `_` are wildcards. Every other character matches itself. (`like` has no `escape` clause here, so `%` and `_` themselves cannot be written as literals.)

# The semantics edition

`BUILTIN_SEMANTICS_EDITION` is the number that makes stored rows of materialized views count as outdated after a built-in changes its result. **Do not raise it.** It was 1 at the last release (v6.4.0) and is 2 now, and one step for each release is enough (`docs/releasing.md` § The semantics edition). Only this ticket's name has to be added to the history line for 2. If a release has gone out with 2 in the meantime, raise it to 3 with a new history line instead.

Two statements in the original report no longer hold, and need no work. The line-break change to `like` and `glob` is already named in that history line. `@quereus/store` now compares the edition when it reopens (`docs/mv-backing-host.md` § The edition in the store's two entries), so its views are computed again too. Rows that a check or a generated column with such a pattern has already let in or computed stay as they are.

# A ticket at the same site

`bug-like-and-glob-with-many-wildcards-take-exponential-time` replaces the regular expressions in this file with a direct matcher, and says it carries this correction if it lands first. If `compileLike` no longer builds a regular expression when you start, check that the tests below exist and pass, add what is missing, and finish. Do not begin that rewrite here.

# TODO

- Add `?` to the escape list in `compileLike`.
- `patterns.spec.ts`, `simpleLike semantics` table: `['%?', 'plain', false]`, `['%?', 'what?', true]`, `['what?', 'what?', true]`, `['what?', 'wha', false]`, `['?abc%', '?abc', true]`.
- `patterns.spec.ts`: one test that loops over every ASCII punctuation character `c` except `%` and `_`. Pattern `a${c}b` matches the text `a${c}b`, and does not match `ab` or `axb`; pattern `c` matches the text `c` and not `x`. Name the character in the assertion message.
- `06.1.3-like-glob-edges.sqllogic`, with a small table and a `drop table` at the end. Columns are `not null` unless declared `null`. For `create table like_q (id integer primary key, note text null, pat text)` with the rows `(1,'plain','%?'), (2,'what?','what?'), (3,'wha','what?'), (4,null,'%?')`:
  - constant pattern, `note like 'what?'`: id 2
  - pattern from a column, `note like pat`: id 2
  - `note not like '%?%'`: ids 1 and 3
  - function form, `like('what?', note)`: id 2
  - after `delete from like_q where note like '%?'`: ids 1, 3 and 4 are left
- `docs/functions.md` line 123: say that every other character, `?` included, matches itself.
- `derivation-stamp.ts`: add `bug-a-question-mark-in-a-like-pattern-is-not-literal` to the end of history line 2.
- Run `yarn workspace @quereus/quereus run test` and `yarn workspace @quereus/quereus run lint`.
