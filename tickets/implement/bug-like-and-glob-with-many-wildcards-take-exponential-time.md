---
description: One `like` or `glob` pattern with several wildcards can take seconds, minutes or longer on a single short text that does not match, and nothing can interrupt it. Match without regular expressions, so the time stays small for every pattern.
architecture: docs/functions.md
files:
  - packages/quereus/src/util/patterns.ts   # `compileLike`, `compileGlob`: replace the regular expression
  - packages/quereus/test/patterns.spec.ts   # case tables, memoization tests; the new tests go here
  - packages/quereus/test/logic/06.1.3-like-glob-edges.sqllogic   # must pass unchanged
  - docs/functions.md   # lines 123-124, the `like` and `glob` rows
repro: verified
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-pattern-with-many-wildcards-takes-exponential-time`, 2026-12-24).

# Cause

`compileLike` turns every `%` into `.*` and compiles one anchored regular expression; `compileGlob` does the same with `*`. When a text does not match, the regular expression engine tries every way to divide the text among the wildcards. Reproduced on 2026-12-30 in Node 24 with a copy of the current code and a text of 300 times `a`: `%a%b` 0.1 ms, `%a%a%b` 9 ms, `%a%a%a%b` 3,416 ms, and `glob` `*a*a*a*b` 709 ms.

The two related tickets, `bug-a-question-mark-in-a-like-pattern-is-not-literal` and `bug-like-and-glob-wildcards-stop-at-a-line-break`, have landed. Every answer of the current code is therefore the right one: this change must alter no result, and `BUILTIN_SEMANTICS_EDITION` stays as it is (a change of speed does not raise it, see `docs/releasing.md` § The semantics edition).

# Design

Below, a *run wildcard* is `%` in `like` and `*` in `glob`: any number of characters. Everything else in a pattern matches exactly one character (code point).

1. Parse the pattern into elements. `like` and `glob` have separate parsers and share everything after that. An element is a run wildcard, any one character, a literal code point, or (glob only) a character class: `{ negated, ranges }`.
2. Split the elements at the run wildcards into *segments*. Each has a fixed length in code points.
3. Match: the first segment must match at the start of the text, the last one at the end, and each one between is searched for from where the previous one ended, taking the first place it is found. The first place is always a safe choice, because the wildcard after it can absorb the rest, so nothing is ever tried again. With no run wildcard the only segment must cover the whole text. Drop empty middle segments (adjacent wildcards).

The last segment must not begin before the end of the previous match: `a%a` does not match `a`.

A segment comes in two forms:

- **All literal**: `startsWith(word, position)`, `indexOf(word, position)`, `endsWith(word)`.
- **With a one-character wildcard or a class** (and the exception below): a loop over code points, tried at each code point of the text in turn. For the last segment, step back from the end of the text by the segment's number of code points, then match forward.

This replaces the ticket's original proposal, one loop over single characters that returns to the last wildcard. That loop gives the same answers and the same worst-case bound, but was measured at 10 to 40 times slower than today's regular expression for searches such as `%word%` over 400-character texts. Splitting into segments also makes separate fast paths for `%word%`, `word%`, `%word` and `word` unnecessary: they are the ordinary case.

## Details that are easy to get wrong

- **Half of a surrogate pair in a pattern.** JavaScript's string searches compare 16-bit units, but today's regular expressions compare code points: `%\ude00` does not match `😀`, while `'😀'.endsWith('\ude00')` is true. A literal segment that holds an unpaired surrogate (`/[\ud800-\udfff]/u.test(word)`) must use the code point loop. Do not use `isWellFormed`; older JavaScript engines lack it.
- **Class syntax**, as today: `^` directly after `[` negates; a `]` directly after `[` or `[^` is a member; a backslash is an ordinary member; an unclosed `[` is a literal `[`, and what follows it is parsed as ordinary pattern text. Read members left to right: if the next member is `-` and another follows it, the three form a range (`[--a]` is a range from `-`; the last `-` in `[a-]` and the second `-` in `[a-c-e]` are literal).
- **A closed class with a reversed range** (`[z-a]`) makes the whole pattern match nothing. Keep `NEVER_MATCH` and the log line for this case. A `like` pattern can no longer fail to compile, so its `try`/`catch` goes.
- **Memoization stays**: parsing and splitting happen in the compile step, once a pattern. Comments that say "RegExp" (`PatternMatcher`, the memoization test) need rewording.

# Measurements of a prototype of this design

- Same answer as today's code for about 448,000 random `like` cases and as many `glob` cases, with patterns and texts containing line breaks, classes, reversed ranges, emoji and unpaired surrogates.
- Twelve wildcards, last letter absent, 10,000 characters: under 1 ms for both.
- Worst shapes tried, 10,000 characters: `%_` + 1,000 `a` + `b%` 43 ms; `*` + 1,000 `[a-c]` + `b*` 99 ms. That is the length of the text times the length of the pattern.
- Time per match, today → prototype (one run, small differences are noise):

| Pattern | 20 characters | 400 characters |
|---|---|---|
| `%word%` | 123 → 153 ns | 352 → 79 ns |
| `%amet` | 170 → 56 ns | 940 → 28 ns |
| `%lo%do%` | 91 → 98 ns | 447 → 93 ns |
| `%l_r%` | 149 → 299 ns | 284 → 289 ns |
| `%zz_%` | 83 → 325 ns | 869 → 4,942 ns |
| `*w?rd*` (glob) | 58 → 324 ns | 355 → 245 ns |

The slower case is a middle segment that mixes literals with `_`, `?` or a class and is not found early. Accept it, with a `NOTE:` at the search loop: if such patterns show up in profiles, jump to candidates with `indexOf` on the segment's literal beginning.

# TODO

- Replace the regular expressions in `compileLike` and `compileGlob` as designed, in small functions: two parsers, a class parser, the split, the two segment forms, the matcher.
- Extend the case tables in `test/patterns.spec.ts` (existing rows unchanged) with the branches the new code adds and no row covers yet: first and last segment overlapping (`a%a` against `a` and `aa`), a last segment with `_` after an emoji, adjacent wildcards, a literal half surrogate against an emoji, and for `glob` an unclosed `[`, `[]a]`, `[a-]`, and a reversed range beside a wildcard (`*[z-a]*`).
- Add the reproduction: twelve wildcards and an absent last letter on 10,000 characters, under 50 ms, for `like` and for `glob`. Confirm the smaller case `%a%a%a%b` on 300 characters is slow on the old code; do not run the twelve-wildcard case there, it does not end.
- Before handing off, compare old and new code on random patterns and texts in a throwaway script outside the repository, as above; do not add it to the test suite.
- `docs/functions.md`: say in the `like` and `glob` rows that the time is at most proportional to text length times pattern length.
- Run `yarn workspace @quereus/quereus run test` and `run lint`.
