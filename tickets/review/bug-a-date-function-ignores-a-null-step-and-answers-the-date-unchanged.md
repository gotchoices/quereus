---
description: A date function given a missing or unreadable step, such as "add null months", used to return the starting date unchanged, which looks like a right answer. It now returns null, as SQLite does.
architecture: docs/datetime.md
files:
  - packages/quereus/src/func/builtins/datetime.ts   # `sortModifiers`, `applySortedModifiers`, `processDateTimeArgs`, `processStrictArgs`, `applyTemporalModifier`, `applyModifiers`
  - packages/quereus/src/schema/derivation-stamp.ts   # history line 2 of `BUILTIN_SEMANTICS_EDITION`
  - packages/quereus/test/logic/06-builtin_functions.sqllogic   # after the `strftime('%Y-%m-%d', '2024-07-26')` case
  - docs/datetime.md   # § Modifiers
difficulty: easy
repro: verified
severity: wrong-result
likelihood: unusual
---

# What changed

A step (modifier) that cannot be applied makes the result null; none is skipped any more. This holds for `date`, `time`, `datetime`, `julianday`, `strftime` and the three `epoch_*` functions.

- `sortModifiers` replaces the two loops that sorted modifiers in `classifyArgs` and `processStrictArgs`. It returns null when a modifier is not text (null, number, blob).
- `applyTemporalModifier` returns null for text it does not know, still with the warning log. `applyModifiers` stops at the first null.
- `applySortedModifiers` holds the timezone conversion and the steps, which both paths used to repeat.
- `epoch_*` still accept `subsec` and `unixepoch` with no effect: the sorter takes them out and the strict path does not read them.
- The unused `_CONTROL_MODIFIERS` set and the `ControlModifier` type are removed.
- `BUILTIN_SEMANTICS_EDITION` stays 2 (last release tag is v6.4.0, which had 1); this ticket's slug is added to history line 2.
- docs/datetime.md § Modifiers states the new rule and the `epoch_*` exception, and `weekday N` now says forward instead of backward.

# Behavior to check

- `unixepoch` detection was rewritten. It was "any argument equals `unixepoch` and the time value is a number"; it is now "the first argument is `unixepoch`, or one of the modifiers is". `parseToTemporal` reads the flag only for a number, so the results should be the same.
- SQLite modifiers Quereus does not implement (`auto`, `julianday`, `ceiling`, `floor`, `subsecond`, `+HH:MM`) were ignored and now give null. The ticket decided this, and the docs name them.
- The order of `localtime` and `utc` against other steps is unchanged; `backlog/bug-date-modifiers-are-not-applied-in-order` covers it.

# Tests added

All in `06-builtin_functions.sqllogic`:

- `date` with a null, a null concatenation, a number and a blob as the step: null
- `date` with six kinds of unknown text, one followed by a valid step: null
- `datetime`, `time`, `julianday`, `strftime`, `date('now', 'localtime', null)` and `date('unixepoch', 86400, null)`: null
- `epoch_s`, `epoch_ms`, `epoch_s_frac` with a null step, and `epoch_s` with unknown text: null
- The reported case: the number of months comes from a left join, one row matched and one not
- `epoch_s` with `subsec` and with `unixepoch` keeps its value; `date('unixepoch', 86400)` and `date('2026-01-31', 'unixepoch')` are unchanged

# Validation

`yarn build`, `yarn test` (every workspace, no failures; 11,846 passing in the engine package) and the engine package's `lint` all pass. `yarn test:store` was not run: the change does not touch storage. The new tests were not run against the old code; the ticket records the old results for the same calls.
