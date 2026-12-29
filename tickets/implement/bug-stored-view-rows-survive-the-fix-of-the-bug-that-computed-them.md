---
description: When a new release fixes a query that gave a wrong result, a materialized view that stored the wrong rows keeps them after the upgrade. The number that is meant to expire such rows has never been raised, and nothing asks for it at a release.
architecture: docs/mv-backing-host.md#derivation-stamp
files:
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (line 32) and its comment (21-31)
  - docs/mv-backing-host.md   # line 41: what the number covers
  - docs/releasing.md   # the `PROTOCOL_VERSION` section (128-138) is the model; the checklist (140-150)
  - scripts/release-guard.js   # asks one question today
  - packages/quereus/test/derivation-stamp.spec.ts
repro: read in the source at v6.4.0. Nothing was run.
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

A storage module can keep a *derivation stamp* beside the stored rows of a maintained table. At the next open the engine computes the stamp again. If the two are equal, the stored rows are used as they are and the body is not run.

The stamp covers the definition, the sources and the versions of application functions. Everything built in is covered by one number, `BUILTIN_SEMANTICS_EDITION`. Its comment says that it is raised whenever the engine's result for some body changes. It is still 1, the value it was introduced with.

Changes since then that gave some body another result over the same rows:

- NaN is no longer equal to every number (`bug-bound-nan-parameter-reaches-comparisons-and-storage`).
- A join over a union read the first leg's column twice (`bug-join-over-union-reads-first-legs-repeated-column`).
- Overlapping ranges joined by `or` returned rows twice (`or-of-overlapping-ranges-returns-rows-twice`).
- A reordered join gave `select *` its columns in another order (`bug-join-reordering-permutes-select-star-columns`). Its completed ticket records "no determinism-edition bump".

A view filled by one of those bugs keeps the wrong rows after the upgrade that fixes it. The stamp still matches, so nothing computes them again. Only `refresh materialized view`, or a later write to the affected source rows, does.

Several open tickets change query results and would leave the same rows behind.

# Expected

After an upgrade to a release that changes any query result, a maintained table with a stamp from an older release is computed again once, at its first open.

# Direction

**1. Raise the number to 2 now.** This also covers the changes above.

**2. Keep a history in the comment.** One line for each number, naming the tickets whose change it stands for. The entry for 2 starts with the four above.

**3. State the rule at the constant, in `mv-backing-host.md` and in `releasing.md`:**

- The number at a release is higher than at the release before it if any change in between can give a query, a view body, a check, a default or a piece of saved SQL text another result over the same stored rows. This includes the parser reading the same text another way, and a wrong fact in the planner that made a plan drop or repeat rows.
- One step for each release is enough, however many such changes it holds. The first change after a release raises the number. Later ones add their name to the same history line. If two branches both raise it, the merge keeps one step and both names.
- When in doubt, raise it. A step too many costs one computation of each stored view. A step too few keeps wrong rows with no message.
- It does not rise for a statement that used to be refused and now runs, for a change of speed or row order without `limit`, or for a change in what a write accepts.

**4. Make the release ask.** `release-guard.js` reads the constant from the last tag (`git show <tag>:packages/quereus/src/schema/derivation-stamp.ts`) and from the working tree, and prints both.

- Higher: it prints the new history line, asks nothing more, and reminds that the release notes say "stored views are computed again once at the first open".
- Equal: it lists the tickets completed since the tag and asks a second question, "Can any of these change the result of a query over the same rows?". Only the typed answer `no` goes on. An empty answer or `yes` stops the release and names the constant.
- Lower, or not readable in the tree: it stops. If the tag has no such file, it says so and asks the second question.

Put the comparison in a small function that takes the two file texts, so that a test can call it without git.

**5. How other tickets refer to this.** A ticket that changes results has `prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them` and the sentence "Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line." Its review checks that line. Give the sentence to the open tickets that need it: `bug-a-question-mark-in-a-like-pattern-is-not-literal` and `bug-grouping-over-a-lateral-function-merges-different-groups`.

# Considered and rejected

- **Use the package version.** It cannot be forgotten, but every patch release would then compute every stored view again, and reading the version at run time needs a generated file on every platform. The comment at the constant already records this.
- **Detect a result change from the diff of the test files.** Most fixes add cases and change none, so the check would be silent for them.
- **One number for each area (joins, functions, parser).** Fewer views would be computed again, but someone has to know which areas a planner fix reaches. That is the judgement that failed here.

# What it costs

- Each step computes each stamped view once at the first open after the upgrade. Several steps between two releases still cost one computation.
- An older release that opens the store later finds a stamp with an unknown number and computes the views again as well. Two versions that take turns on one store each compute them at every switch. The rows are right each time.
- No storage layout changes. The number inside newly written stamps does. Nothing here is sent to a peer.
- `@quereus/store` keeps no stamps and gets nothing from this. That is the ticket `bug-the-key-value-store-keeps-view-rows-an-older-engine-computed`.

# Tests

- `derivation-stamp.spec.ts`: rows stored with a stamp of the edition before the current one are computed again on reopen, and the new stamp is written. Write the number as "current minus one", not as 1. Prove that the test reads the stored rows: put a row into the backing that the body would not produce, and expect it gone. The same row under the current edition stays.
- A unit test of the guard's comparison: higher, equal, lower, missing on one side, file missing at the tag.
- `yarn docs:check`.

# Not verified

- That no test or fixture in the repository pins `"edition":1` in a stamp. Search for it before changing the constant.
- The four examples were taken from their completed tickets. Whether each one can reach a stamped view was not run.
