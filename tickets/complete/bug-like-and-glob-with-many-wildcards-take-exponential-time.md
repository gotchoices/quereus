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

`compileLike` and `compileGlob` parse the pattern into elements, cut them at `%` / `*` into segments of fixed length, and match the first segment at the start of the text, the last at the end, and each middle one at the first place it is found. Nothing is tried twice, so the time is at most proportional to text length times pattern length. Segments of plain text use `startsWith`, `indexOf` and `endsWith`; the others loop over code points. Memoization is unchanged.

No result changes, so `BUILTIN_SEMANTICS_EDITION` stays. The one difference: a pattern of about 100,000 characters used to fail with `Regular expression too large` and now matches normally.

## Review findings

**Correctness: nothing found.** The implement diff and the old code were read side by side, including the class syntax, the unclosed `[` shortcut, the overlap rule for the last segment, and whether a string search can stop in the middle of a surrogate pair (it cannot, because words with an unpaired surrogate go to the code point loop). Old and new code were then compared in a throwaway script on every pattern and text over small alphabets, instead of random ones: 25.3 million pairs, no difference. That covered `like` patterns up to 6 characters over `%_ab`, `glob` patterns up to 6 characters over `*[]^-ac\`, and both languages with surrogate halves.

**Time: the claim holds for the shapes tried.** On 10,000 characters: 5,000 wildcards 1.1 ms; `%_` + 1,000 `a` + `b%` 73 ms; `*` + 1,000 `[a-c]` + `b*` 144 ms. Parsing 100,000 unclosed `[` took 7 ms.

**Callers: nothing found.** The `like` operator (constant and per-row pattern) and the `like` and `glob` functions use the same entry points as before. No code outside `packages/quereus` imports the module.

**Docs: one gap, fixed.** The `glob` row in `docs/functions.md` did not mention character classes at all. It now gives their syntax, the unclosed `[` and the reversed range. `docs/sql-functions.md` needed no change.

**Tests: none added, none cut.** Each new row covers a branch of the parsers or the segment rules. The two 50 ms tests are the reproduction, and the measured time is far below the bound.

**Tripwires: none new.** The slower search for a middle segment such as `zz_` in `%zz_%` already has an accepted-tradeoff `NOTE:` in `characterSegment`; left alone.

**Same kind of fault elsewhere: one, added to an open ticket.** The other built-in function in `string.ts` that builds a regular expression from user text is `trim` / `rtrim` with a list of characters. It takes four times as long for twice the text (`rtrim` over 80,000 characters: 7.8 s). `bug-built-in-functions-give-wrong-values-for-ordinary-input` in `backlog/` already covers that expression for wrong results, so the measurement was added there.

# Validation

All 477 spec files of `packages/quereus` pass, run as four parallel Mocha processes, then the timing-sensitive files (`performance-sentinels`, `bench-calibration`, `patterns`) on their own. `yarn workspace @quereus/quereus run lint` passes. Store mode and the other packages were not run.
