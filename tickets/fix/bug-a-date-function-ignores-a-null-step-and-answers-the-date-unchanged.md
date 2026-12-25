---
description: `date(d, null)` answers `d` instead of null. A date moved by a number that a row does not have, such as `date(d, '+' || months || ' months')`, therefore comes back as the starting date, which looks like a right answer. SQLite gives null. A step the functions cannot read is ignored in the same way.
architecture: docs/datetime.md
files:
  - packages/quereus/src/func/builtins/datetime.ts   # `classifyArgs` (`if (typeof mod !== 'string') continue`), `processStrictArgs` (`.filter(typeof m === 'string')`), `applyTemporalModifier` (the `warnLog` and `return dt` at its end)
  - packages/quereus/test/logic/06-builtin_functions.sqllogic
  - docs/datetime.md   # § Modifiers, the paragraph after the list
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
difficulty: easy
repro: run on v6.3.0, every row of the table below; v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-date-moved-by-a-missing-number-comes-back-unchanged`, 2026-12-25).

# Why

A table of tax deeds is joined to a table that gives each class of property its redemption period in months. A deed whose class is not filled in has no period, so its last day is `date(recorded_on, '+' || null || ' months')`. The step is null, the function leaves it out, and the last day comes back as the day the deed was recorded. The report then says that the period has passed. Null would have said that it is not known.

# What each expression gives

| Expression | Today | SQLite |
|---|---|---|
| `date('2026-01-31', null)` | `2026-01-31` | null |
| `date('2026-01-31', '+' \|\| null \|\| ' days')` | `2026-01-31` | null |
| `datetime('2026-01-31', null)` | `2026-01-31 00:00:00` | null |
| `julianday('2026-01-31', null)` | `2461071.5` | null |
| `strftime('%Y-%m-%d', '2026-01-31', null)` | `2026-01-31` | null |
| `date('now', 'localtime', null)` | today | null |
| `date('2026-01-31', '+x days')`, `date('2026-01-31', 'nonsense')`, `date('2026-01-31', '+90')` | `2026-01-31` | null |

The SQLite column is from its documented behavior, not from a run. Right today and to be kept: `date(null, '+1 day')` is null, `'90 days'` without a sign is read, and `'+1 month'` from January 31 is February 28, where SQLite rolls on to March 3.

# Expected

- **A null step makes the result null,** in every function of the file, the `epoch_*` ones included. The document says nothing about null, so this is a plain fault. A number or a blob as a step is left out in the same line and should be decided with it.
- **A step that cannot be read makes the result null.** This one changes the document, which says "Unrecognized modifiers are typically ignored". The reason to change it is the same: a misspelled or half-built step gives a date that looks right. If ignoring them is wanted, fix the first point alone and leave the sentence.

# Tests

The table's rows in `06-builtin_functions.sqllogic`, one of them over a left join whose right side has no row, and the same null for `epoch_s` and `epoch_ms`.

A fix changes the rows a query returns, so it needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

**Beside it:** `backlog/bug-date-modifiers-are-not-applied-in-order` touches the same function. The document also says that `weekday N` moves a date backward; the code moves it forward, as SQLite does.
