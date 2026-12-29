---
description: When a new release fixes a query that gave a wrong result, a materialized view that stored the wrong rows kept them after the upgrade. The number that expires such rows is now raised, and the release script asks about it before every release.
architecture: docs/mv-backing-host.md#derivation-stamp
files:
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` is 2; rule and history in its comment
  - scripts/semantics-edition.js   # `compareEditions`: takes the two file texts
  - scripts/semantics-edition.test.mjs
  - scripts/release-guard.js   # `checkSemanticsEdition`, `ticketsLandedSince`
  - packages/quereus/test/derivation-stamp.spec.ts
  - docs/releasing.md   # § The semantics edition: the full rule
  - docs/mv-backing-host.md   # `edition` row of the stamp table
repro: static
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

# What was built

**The number.** `BUILTIN_SEMANTICS_EDITION` is 2 (v6.4.0 has 1). Every derivation stamp written by an older version stops matching, so each stamped maintained table is computed again once at its first open. A search found no test or fixture that pinned the old number.

**The history.** The constant's comment has one line for each number. The line for 2 names the four tickets the original report listed, and five completed since v6.4.0 that I judged to change a result: `bug-grouping-over-a-lateral-function-merges-different-groups`, `bug-like-and-glob-wildcards-stop-at-a-line-break`, `bug-qualified-star-over-an-unaliased-view-fails`, `bug-saved-sql-loses-parentheses-that-change-its-meaning`, `bug-two-totals-with-different-question-marks-show-the-same-value`.

**The rule.** `docs/releasing.md` § The semantics edition has it in full. The constant's comment and the stamp table in `docs/mv-backing-host.md` have a short form that points there.

**The release guard.** After the `yarn check` question it finds the last `v*` tag, compares the number there with the working tree and prints both.

| Number now | What happens |
|---|---|
| higher | prints the history lines added since, and the sentence the release notes need; no question |
| equal | lists the tickets implemented or completed since the tag and asks; only `no` goes on |
| lower, or not readable in the tree | stops |
| tag has no file, or no number in it | says so, then asks as for equal |

The ticket list comes from the git history, not from the folders, because old completed tickets are swept out of that folder.

**Release notes.** `.release-notes.pending.md` now says that stored views are computed again, and that `@quereus/store` is not covered. The file is gitignored, so it is not in the diff.

**The other tickets.** `bug-a-question-mark-in-a-like-pattern-is-not-literal` already had the `prereq:` and the sentence about raising the number. `bug-grouping-over-a-lateral-function-merges-different-groups` was completed before this one, so it is named in the history line instead.

# Tests

- `derivation-stamp.spec.ts`, "recomputes rows stored under the edition before the current one, and keeps those of the current one": plants a row the body would not produce. Under the current number it stays, which shows that the stored rows are read; under the current number minus one it is gone and the new stamp is written.
- `semantics-edition.test.mjs`: higher, equal, lower, file or number missing at the tag, number missing in the tree; and the real source file has one history line for each number, so a raise without a line fails `yarn test`.

# Validation

`yarn test` (every package and the script tests), `yarn docs:check`, `yarn build`, and the lint and test-file type check of `packages/quereus` pass.

I also ran the real guard with scripted answers against v6.4.0, replacing only the number it read from the tree: 2 (goes on), 1 with `no` (goes on), 1 with `yes` (stops), 0 (stops), unreadable (stops). That driver is not kept.

# Known gaps

- The choice of the five added tickets is a judgement from their completed tickets; none was run against a stamped view. A name too many does no harm, since the number rises once either way.
- The history line for 2 is not a complete list of result changes between the introduction of the number and v6.4.0.
- The path for a tag without the file was tested only in `compareEditions`, not through git.
- `yarn test:store` was not run: `@quereus/store` keeps no stamps. It is the subject of `bug-the-key-value-store-keeps-view-rows-an-older-engine-computed`.
- The guard relies on the operator's answer when the number is equal. It cannot detect a result change by itself.

## Review findings

**Checked:** the implement diff against the original ticket's direction, the guard and its comparison function, the spec and script tests, all three places that state the rule, the pending release notes, and every open ticket that mentions the number. `yarn lint`, `yarn test` and `yarn docs:check` pass. The real guard was run with scripted answers and a substituted number: 2 goes on; 1 with `no` goes on; 1 with `yes`, 0 and an unreadable number stop.

**Fixed here (minor):**

- The guard listed only completed tickets. A ticket still in `tickets/review/` has its code in the release already, so a result change could ship without being listed. The list now also takes tickets added to `tickets/review/` since the tag. `docs/releasing.md` says so.
- The rule in `docs/releasing.md` contradicted itself: a check that gives another result raises the number, but "a change in what a write accepts" does not. It now says that the exception holds only when no expression, a check included, gives another value.

**Major findings, new tickets:** none. The one gap that remains for users, that `@quereus/store` keeps no stamps, is already `bug-the-key-value-store-keeps-view-rows-an-older-engine-computed`.

**Considered, nothing done:** the guard's list does not show commits made outside a ticket. No such commit since v6.1.0 touches `packages/*/src`, so there is nothing to list today; the question itself still depends on the operator.

**Tripwires:** none recorded. The existing accepted-tradeoff `NOTE:` at the constant (a hand-maintained number) already covers the remaining risk and states when to revisit it.

**Tests:** none added or cut. The existing ones each cover a separate branch or the reported bug, and the change to the guard's list is a git path argument, checked by running the guard.
