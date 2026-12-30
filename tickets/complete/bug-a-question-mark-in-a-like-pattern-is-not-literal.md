---
description: A question mark in a `like` pattern was not taken as a question mark, so such patterns matched the wrong texts. It now matches only itself, as in SQLite.
architecture: docs/functions.md
files:
  - packages/quereus/src/util/patterns.ts   # `compileLike`: `?` added to the escape list
  - packages/quereus/test/patterns.spec.ts
  - packages/quereus/test/logic/06.1.3-like-glob-edges.sqllogic
  - packages/quereus/src/schema/derivation-stamp.ts   # history line 2 only
  - packages/quereus/src/planner/analysis/comparison-collation.ts   # comment only
  - docs/functions.md   # the `like(pattern, string)` row
difficulty: easy
repro: verified
---

# What changed

`compileLike` now escapes `?` with the other characters that have a meaning in a regular expression, so in a `like` pattern only `%` and `_` are wildcards. The `like` operator and the `like()` function both use it. `compileGlob`, where `?` is a wildcard, is unchanged. `BUILTIN_SEMANTICS_EDITION` stays 2, because the newest release tag (v6.4.0) shipped with 1.

Rows that a check or a generated column with such a pattern already let in or computed stay as they are. `like` still has no `escape` clause.

## Review findings

**Checked**

- The implement diff, and the escape list against the regular expression syntax characters: all are now covered except `/`, which needs no escape in `new RegExp`. The punctuation test covers this too.
- Every use of `like` in the packages' `src`: the operator with a constant pattern, the operator with a per-row pattern, and the function all reach `compileLike`. The planner's uses only classify the operator or estimate row counts; none interprets the pattern text.
- The tests: the table rows and the punctuation loop overlap slightly on `?`, but the rows are the reported cases and the loop covers the whole class. None cut, none added.
- Docs: `docs/functions.md` states the rule. The shorter entries in `docs/sql-functions.md` and `docs/sql-select.md` do not describe wildcards and are not wrong.
- `yarn workspace @quereus/quereus run test` (11799 passing, 23 pending) and `run lint` pass. `06.1.3-like-glob-edges.sqllogic` also passes in store mode, which the implementer had not run.

**Found and fixed (minor)**

- A comment in `comparison-collation.ts` said that `simpleLike` folds case. It is case-sensitive; the comment now says so. This was made after the test and lint runs and changes no code.

**Major findings / new tickets**: none. The time taken by patterns with many wildcards is already covered by `bug-like-and-glob-with-many-wildcards-take-exponential-time`.

**Tripwires**: none new. The existing `NOTE:` on the pattern cache key already covers a future `escape` clause.

**Not run**: the rest of the store-mode suite and the other packages' tests; the change is one character in a function that does not depend on storage.
