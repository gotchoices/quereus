---
description: A date function given a missing or unreadable step, such as "add null months", returns the starting date unchanged, which looks like a right answer. It should return null, as SQLite does.
architecture: docs/datetime.md
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
files:
  - packages/quereus/src/func/builtins/datetime.ts   # `classifyArgs`, `processStrictArgs`, `processDateTimeArgs`, `applyTemporalModifier`, `applyModifiers`
  - packages/quereus/src/schema/derivation-stamp.ts   # history line 2 of `BUILTIN_SEMANTICS_EDITION`
  - packages/quereus/test/logic/06-builtin_functions.sqllogic   # after the `strftime('%Y-%m-%d', '2024-07-26')` case
  - docs/datetime.md   # § Modifiers
difficulty: easy
repro: verified
severity: wrong-result
likelihood: unusual
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-date-moved-by-a-missing-number-comes-back-unchanged`, 2026-12-25). The case behind it: `date(recorded_on, '+' || months || ' months')`, where `months` comes from a left join with no matching row. The result is `recorded_on`, so a report says a period has passed when its length is not known.

# Reproduced

Run on 2026-12-30 against the built `packages/quereus/dist`. Each of these returned the starting value and must return null:

- `date('2026-01-31', X)` for X = `null`, `'+' || null || ' days'`, `'+x days'`, `'nonsense'`, `'+90'`, `90`, `x'01'`, `''`, `'weekday 9'`
- `datetime('2026-01-31', null)`, `time('10:00', null)`, `julianday('2026-01-31', null)`, `strftime('%Y-%m-%d', '2026-01-31', null)`, `date('now', 'localtime', null)`, `date('unixepoch', 86400, null)`
- `epoch_s`, `epoch_ms` and `epoch_s_frac` of `('2026-01-31', null)`

# Cause

Two places in `datetime.ts` drop a step without a word:

1. A step that is not text is skipped: `if (typeof mod !== 'string') continue` in `classifyArgs`, and the `typeof m === 'string'` filter in `processStrictArgs` (the `epoch_*` functions).
2. A text step that matches nothing reaches the end of `applyTemporalModifier`, which logs a warning and returns `dt` unchanged.

# Decisions

- **Null, a number, a blob or any other value that is not text, as a step: the result is null.**
- **Text that is not a known modifier: the result is null.** This replaces the documented "Unrecognized modifiers are typically ignored". The reason is the same as for null: a misspelled or half-built step gives a date that looks right. SQLite modifiers that Quereus does not implement (`auto`, `julianday`, `ceiling`, `floor`, `subsecond`, `+HH:MM`) were ignored and now give null too; adding them is not part of this ticket.
- **The `epoch_*` functions must keep accepting `subsec` and `unixepoch`, with no effect.** `processStrictArgs` handles only `localtime` and `utc` itself, so today those two words fall through to `applyTemporalModifier` and are ignored there. After the change they would turn the result into null: `epoch_s('2026-01-31', 'subsec')` gives 1769817600 today and must still. The simplest way is one shared function that sorts the modifiers for both paths; the strict path then ignores `subsec`. It also removes the duplicate loop.

Unchanged, checked in the same run: `date(null, '+1 day')` is null; `'90 days'` without a sign is read (2026-05-01); `'+1 month'` from January 31 gives 2026-02-28; `date('2026-01-31', 'unixepoch')` gives 2026-01-31; `date('unixepoch', 86400)` gives 1970-01-02.

`backlog/bug-date-modifiers-are-not-applied-in-order` changes how `localtime` and `utc` are ordered in the same functions. Leave that behavior alone here.

# Sketch

```ts
interface SortedModifiers {
	targetTimeZoneId: string;
	subsec: boolean;
	arithmeticModifiers: string[];
}

/** Sorts modifiers into control settings and arithmetic steps; null when one is not text. */
function sortModifiers(modifiers: ReadonlyArray<SqlValue>): SortedModifiers | null

/** Applies one step; null when the text is not a known modifier. */
function applyTemporalModifier(dt: Temporal.ZonedDateTime, modifier: string): Temporal.ZonedDateTime | null
```

`applyModifiers` already returns `ZonedDateTime | null`, and every caller already maps a null `dt` to a null result. Keep the warning log for unknown text. Do not throw and catch for this case (AGENTS.md: exceptions are not control flow).

# TODO

- Add failing cases to `06-builtin_functions.sqllogic`: the table above in a few multi-column selects with aliases, the three `epoch_*` functions included; one select over a left join whose right side has no row; and one for `epoch_s('2026-01-31', 'subsec')` keeping its value
- Make both functions share one modifier sorter that gives null for a step that is not text
- Make `applyTemporalModifier` return null for unknown text, and `applyModifiers` stop at the first null
- Raise nothing in `BUILTIN_SEMANTICS_EDITION`: it is already 2 and the last release (v6.4.0) had 1. Append this ticket's slug to history line 2, as docs/releasing.md § The semantics edition asks. If a release has happened since, raise it instead
- docs/datetime.md § Modifiers: replace "Unrecognized modifiers are typically ignored…" with the new rule (null, non-text and unknown text all give `NULL`), and say that `subsec` and `unixepoch` have no effect on `epoch_*`. In the same list correct `weekday N`: it moves the date forward to the next such weekday, not backward (`applyWeekdayAdjustment` and `17-weekday-modifier.sqllogic` both show forward)
- Run `yarn build`, `yarn test`, `yarn lint`
