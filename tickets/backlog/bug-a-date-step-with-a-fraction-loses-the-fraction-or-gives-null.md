---
description: A date step with a fraction, such as "add half a day", returns the starting date unchanged, and "add one and a half hours" returns null. SQLite applies the fraction in both.
architecture: docs/datetime.md
files:
  - packages/quereus/src/func/builtins/datetime.ts   # `applyRelativeShift`
  - packages/quereus/src/schema/derivation-stamp.ts   # history of `BUILTIN_SEMANTICS_EDITION`
  - docs/datetime.md   # § Modifiers
difficulty: easy
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: The docs promise fractions only for seconds, so refusing the others (null) is a smaller change than matching SQLite's rule for part of a month or year.
---

# A date step with a fraction

Found in the review of `bug-a-date-function-ignores-a-null-step-and-answers-the-date-unchanged`, which made every step that cannot be applied give null. A fraction of a day, month or year is still dropped without notice, so a step computed as `'+' || hours / 24.0 || ' days'` can return a date that did not move.

Run on 2026-12-30, against SQLite 3.45.1:

| Call | Quereus | SQLite |
|---|---|---|
| `datetime('2026-01-10', '+0.5 days')` | 2026-01-10 00:00:00 | 2026-01-10 12:00:00 |
| `datetime('2026-01-10', '+1.5 months')` | 2026-02-10 00:00:00 | 2026-02-25 00:00:00 |
| `datetime('2026-01-10', '+0.5 years')` | 2026-01-10 00:00:00 | 2026-07-11 12:00:00 |
| `datetime('2026-01-10', '+1.5 hours')` | null | 2026-01-10 01:30:00 |
| `datetime('2026-01-10', '+1.5 minutes')` | null | 2026-01-10 00:01:30 |

**Cause:** `applyRelativeShift` truncates the number for days, months and years, and passes a fraction of an hour or minute to `Temporal.Duration.from`, which accepts only whole numbers and throws.

**Expected:** the SQLite results. SQLite adds the whole number of months or years by the calendar, then the fraction as a part of 30 days or 365 days. A fraction must not be dropped without notice in any unit. Once fixed, docs/datetime.md § Modifiers must no longer say that it is.

A fix changes the rows a query returns, so it goes in the history of `BUILTIN_SEMANTICS_EDITION`.
