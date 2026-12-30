---
description: One `like` or `glob` pattern with several wildcards could take seconds, minutes or longer on a single short text that does not match. Matching no longer uses regular expressions, so the time stays small for every pattern.
architecture: docs/functions.md
files:
  - packages/quereus/src/util/patterns.ts   # parsers, segments, `createMatcher`
  - packages/quereus/test/patterns.spec.ts   # case tables, the reproduction
  - docs/functions.md   # the `like` and `glob` rows
repro: verified
---

# What changed

`compileLike` and `compileGlob` no longer build a regular expression. Each has its own parser (`parseLike`, `parseGlob` with `parseClassMembers`) that turns the pattern into elements; everything after that is shared:

- `splitAtRunWildcards` cuts the elements at `%` / `*` into segments of fixed length.
- `createSegment` picks one of two forms. `wordSegment` (only literals) uses `startsWith`, `indexOf` and `endsWith`. `characterSegment` (holds `_`, `?`, a class, or half of a surrogate pair) loops over code points.
- `createMatcher` matches the first segment at the start, the last at the end without overlapping what came before, and each middle one at the first place it is found. Nothing is tried twice.

A `glob` class with a reversed range (`[z-a]`) still makes the whole pattern match nothing and is still logged. Memoization is unchanged. `BUILTIN_SEMANTICS_EDITION` is unchanged.

Two details that go beyond the ticket's design:

- `parseGlob` looks up the last `]` once, so a pattern of many unclosed `[` parses in linear time (10,000 of them: about 1 ms).
- `characterSegment.findFrom` tests the segment's first element before it calls the full match. Without that, `%zz_%` and `*w?rd*` took 5.5 to 11 µs on 400 characters once many different patterns had run in the process; with it, 3.5 to 4.3 µs.

# One difference from the old code

A very long pattern used to make the query fail: with 100,000 literal characters the old matcher threw `Regular expression too large` when first used (30,000 characters still worked). Such patterns now match normally. A statement that used to fail and now runs does not raise the semantics edition (`docs/releasing.md` § The semantics edition). No case was found where the old code returned a different answer.

# Validation

- Old and new code compared in a throwaway script outside the repository: 1.8 million `like` and 1.8 million `glob` cases over three random seeds, no difference. 43 % and 21 % of them matched. Patterns and texts held line breaks, classes, reversed ranges, unclosed brackets, emoji and unpaired surrogates. The script is not in the repository.
- Old code on 300 times `a`: `%a%a%a%b` 3,837 ms, `*a*a*a*b` 679 ms. New code: 0.1 ms for the first; twelve wildcards on 10,000 characters under 0.1 ms for both.
- All 477 spec files of `packages/quereus` and its `lint` pass. The suite was run as four parallel Mocha processes plus one for the timing-sensitive files, not through `yarn workspace @quereus/quereus run test`; the set of files is the same. Store mode (`yarn test:store`) and the other packages were not run; none of them imports `patterns.ts`.

# Tests added, all in `test/patterns.spec.ts`

| Test | Verifies |
|---|---|
| `like` rows `a%a`, `%ab%ab` | the last segment does not overlap an earlier match |
| `like` rows `%a_`, `%_a`, `%__` | the last segment is counted back in code points, and may be longer than the text |
| `like` rows `a%%b`, `a%_%b` | adjacent wildcards |
| `like` row `%b_d%` | the search goes on after a partial match |
| `like` and `glob` rows with `\ud83d`, `\ude00` | half a surrogate pair does not match half of an emoji |
| `glob` rows `a*a`, `*[a-c]?`, `*[😀-😎]*` | the same segment rules with classes |
| `glob` rows `[a`, `[^?`, `[]` | an unclosed `[` is a literal and the rest is ordinary pattern text |
| `glob` rows `[]a]`, `[^]a]`, `[a-]`, `[a-c-e]`, `[--a]`, `[\a]` | class syntax |
| `glob` row `*[z-a]*` | a reversed range beside a wildcard matches nothing |
| `like` / `glob` with twelve wildcards takes under 50 ms | the bug itself; the old code does not finish |

# Known weak points

- Worst shapes on 10,000 characters are slower than the ticket's prototype figures (43 and 99 ms): `%_` + 1,000 `a` + `b%` took 77 to 218 ms, `*` + 1,000 `[a-c]` + `b*` 173 to 399 ms. The lower figures are from a fresh process, the higher ones from one that had already run many patterns. The high ones were measured before the first-element test was added, which does not help these shapes.
- A middle segment that mixes literals with `_`, `?` or a class and is not found early is slower than the old regular expression: `%zz_%` on 400 characters went from about 0.8 to about 4 µs. The ticket accepted this; the `NOTE:` is at the loop in `characterSegment`.
- The 50 ms tests measure wall time. The real time is under 0.1 ms, so only a long pause of the process could fail them.
