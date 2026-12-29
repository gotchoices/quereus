---
description: One `like` or `glob` pattern with several wildcards can take seconds, minutes or longer on a single short text that does not match, and nothing can interrupt it.
architecture: docs/functions.md
files:
  - packages/quereus/src/util/patterns.ts   # `compileLike` and `compileGlob`: every wildcard becomes `.*` in one anchored regular expression
  - packages/quereus/test/patterns.spec.ts   # the `simpleLike` and `simpleGlob` case tables, and the memoization tests
repro: the generated regular expressions were run in Node on 2026-12-24, and `? like ?` in the engine at 6.3.0 on 2026-12-23, with the same result. The source is the same at 6.4.0.
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-pattern-with-many-wildcards-takes-exponential-time`, 2026-12-24).

# Why

`compileLike` turns every `%` into `.*` and compiles one anchored regular expression; `compileGlob` does the same with `*`. When a text does not match, the expression engine backtracks over every way to divide the text among the wildcards: about C(n+k, k) steps for a text of n characters and k wildcards.

A text of 300 times the letter `a`, in Node:

| Pattern | Time |
|---|---|
| `%a%b` | 0.2 ms |
| `%a%a%b` | 19 ms |
| `%a%a%a%b` | 1,454 ms |

Each further wildcard multiplies the time by about n/k. A JavaScript regular expression cannot be interrupted, so a statement's abort signal does not help, and the thread does nothing else until it ends.

# Expected

The time is at most proportional to the length of the text times the length of the pattern, for any pattern. Every answer is the one `bug-a-question-mark-in-a-like-pattern-is-not-literal` expects: a wildcard matches any character, a line break included, and in a `like` pattern a question mark is an ordinary character. Every other answer stays as it is today. If this ticket lands first, it carries both corrections and their tests, raises `BUILTIN_SEMANTICS_EDITION` (`packages/quereus/src/schema/derivation-stamp.ts` line 32), and closes the other one.

# Direction

Match over code points with two positions and no regular expression. On a wildcard, remember its place in the pattern and the current place in the text. On a mismatch, go back to the last wildcard only and let it take one more character. A later wildcard makes an earlier one's choice final, so nothing further back is ever tried again. `_` in a `like` pattern, and `?` and the character classes in a `glob` pattern, are single-character tests inside the same loop. A `?` in a `like` pattern is a literal, as is `*` and `[`: parse the two pattern languages separately and share only the loop. Adjacent wildcards need no special case.

Two things to keep:

- A glob class with an invalid range (`[z-a]`) makes the whole pattern match nothing, and an unclosed `[` is a literal. Both have tests.
- Compilation stays memoized, so parsing the pattern into its elements happens once a pattern and not once a row.

The same loop answers `bug-like-and-glob-wildcards-stop-at-a-line-break`, since a wildcard then means any character. If that one is fixed first by adding the `s` flag, this one becomes slightly worse, because a pattern then runs over the whole text and not over one line. Fixing both in one change avoids that.

A fast path for the common shapes (`%word%`, `word%`, `%word`, no wildcard) through `includes`, `startsWith`, `endsWith` and `===` is worth measuring against today's regular expression.

# Tests

- The existing case tables in `test/patterns.spec.ts`, unchanged.
- Twelve wildcards and a last letter that is absent, on a text of 10,000 characters, in under 50 ms, for `like` and for `glob`.
