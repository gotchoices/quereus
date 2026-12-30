---
description: A date function given a missing or unreadable step, such as "add null months", used to return the starting date unchanged, which looks like a right answer. It now returns null, as SQLite does.
architecture: docs/datetime.md
files:
  - packages/quereus/src/func/builtins/datetime.ts
  - packages/quereus/src/schema/derivation-stamp.ts
  - packages/quereus/test/logic/06-builtin_functions.sqllogic
  - docs/datetime.md
  - docs/sql-functions.md
---

# What changed

A step (modifier) that is null, not text, or not a known word makes the result null in `date`, `time`, `datetime`, `julianday`, `strftime` and the three `epoch_*` functions. SQLite modifiers that Quereus does not implement (`auto`, `ceiling`, `+HH:MM` and others) were ignored before and now give null too. `sortModifiers` and `applySortedModifiers` in `datetime.ts` replace two copies of the same loop. `BUILTIN_SEMANTICS_EDITION` stays 2, and this ticket is in its history. The rule is in docs/datetime.md § Modifiers.

# Review findings

**Checked**

- The implement diff and the whole of `datetime.ts`: argument sorting, both parse paths, error handling, types, duplication, file size (642 lines by `wc -l`). No defect found in the change.
- The rewritten `unixepoch` detection, by reading and by running it: leading, trailing, with a text time value, with other case and spaces, and with no time value. The results are as intended.
- The edition number: v6.4.0 has 1 and the source has 2, so no further increase is needed.
- Uses of the modifiers that now give null, in the source, tests and docs of all packages: none found.
- The added tests: each covers a different function path or kind of bad step. None cut and none added.
- Every doc that mentions modifiers.

**Fixed in this pass**

- docs/sql-functions.md listed the modifiers without saying what an unknown or null one does. It now says so and links to the full rule.
- docs/datetime.md did not say what happens to a fraction in a unit other than seconds. It now states the current behavior.
- `backlog/bug-date-modifiers-are-not-applied-in-order` pointed at a function this change removed. The new names are added.

**Filed**

- `backlog/bug-a-date-step-with-a-fraction-loses-the-fraction-or-gives-null`: `+0.5 days` returns the date unchanged and `+1.5 hours` gives null. It is older than this change and comes from a different function, `applyRelativeShift`. Compared with SQLite 3.45.1.

**Tripwires:** none. The change adds no cost or limit that depends on a later condition.

**Validation:** `yarn build`, `yarn test` (every workspace, no failures; 11,846 passing in the engine package) and the engine package's `lint` pass. `yarn test:store` was not run, because the change does not touch storage.
