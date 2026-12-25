---
description: A duration written as `1 hr 30 min` is stored as 30 minutes, with no error. Every part of the text the parser does not understand is skipped, and the rest is stored as if it were the whole.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/functions.md
files:
  - packages/quereus/src/types/temporal-types.ts   # `parseHumanReadableDuration` (326-372), called by `TIMESPAN_TYPE.validate` (412) and `.parse` (432)
  - packages/quereus/src/func/builtins/conversion.ts   # the comment on `timespan()`
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (32)
  - packages/quereus/test/logic/98-temporal-edge-cases.sqllogic   # 145-176: today's human-readable cases
  - packages/quereus/test/logic/41.2-alter-column.sqllogic   # 203-222: retyping a text column to timespan
  - docs/functions.md   # the human-readable durations; the example at 333 is refused today
  - docs/types.md
repro: read in the source at v6.4.0 (6.3.0 is the same); the table below was run at 6.3.0.
severity: data-loss
likelihood: common
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Why

`parseHumanReadableDuration` adds up every match of a regular expression that may match anywhere in the text. It only checks that there was at least one match, never that the matches cover the text. `hr` is not one of the units, so in `1 hr 30 min` only `30 min` matches. `TIMESPAN_TYPE.validate` calls the same function, so validation cannot catch it.

Insert, update, `timespan()`, `cast`, a literal column default and `alter column … set data type timespan` all go through it. A value stored this way is a valid duration, so it cannot be found afterwards.

# Expected

A text is a duration only when all of it is understood. Everything else raises the usual conversion error, and `cast` gives NULL, as it does for any text it cannot convert.

| Text | Today | Expected |
|---|---|---|
| `1 hr 30 min` | `PT30M` | `PT1H30M` |
| `2 hrs 15 mins` | `PT15M` | `PT2H15M` |
| `1 hr` | error | `PT1H` |
| `1,500 hours` | `PT500H` | error |
| `.5 hours` | `PT5H` | error |
| `1 hour -30 minutes` | `PT1H30M` | error |
| `1h 30min` | `PT30M` | error (`1h` alone is refused today) |
| `−2 hours` with the Unicode minus sign U+2212 | `PT2H` | error |
| `garbage 5 days nonsense` | `P5D` | error |
| `1 hour 30`, `5 minutes ago`, `about 2 hours`, `1 hour and` | the understood part | error |

Unchanged: `1hour30minutes`, `1 hour, 30 minutes`, `1 hour and 30 minutes`, `5 min. 30 sec.`, `+1 hour`, any letter case, spaces around the text. A leading `-` still applies to every part: `-1 hour 30 minutes` is `-PT1H30M`. `1h30m` stays refused, because `m` could be a month or a minute. `1.5 hours` stays refused, because `Temporal.Duration.from` takes no fractional fields.

# Direction

One regular expression for one part (number and unit, with `hr` and `hrs` added), one for what may stand between two parts (white space, a comma, `and`, or nothing), and one built from both that must match the whole text after one optional leading sign. When it does not match, return null: both callers already raise the conversion error. Then read the parts as today.

A period that could end a unit or start a number (`5 min.30 sec`) is refused. That is a change from today, where it reads as `PT5M30S`, and it is the safe side of an ambiguous text.

Raise `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and add this ticket to its history line. The result of a built-in type's conversion changes for the same stored rows, so a maintained table whose body calls `timespan()` or casts to it must be derived again and not adopted. One rise per release is enough for all changes of this kind. The key-value store does not compare the edition when it reopens, so there such a view needs one `refresh materialized view`.

The stored form of a timespan does not change. `docs/functions.md` line 333 shows `timespan('1 minute 30.5 seconds')`, which is refused today and stays refused: replace it with ISO text.

# Edge cases

- A literal default such as `'about 2 hours'` on a timespan column is refused by `create table`. A database that already has one still opens, because catalog import does not check defaults; an insert that uses the default fails.
- A materialized view that calls `timespan()` on such a text fails when it is filled again. While a store is opening, the error is recorded for that view and the others load.
- `alter column … set data type timespan` fails on a partly understood text and leaves the column as it was.

# Tests

- `98-temporal-edge-cases.sqllogic`: every row of the table, the unchanged spellings, and an insert and an update of a refused text on a column (the row keeps its old value).
- `41.2-alter-column.sqllogic`: the retype that fails, and the texts still there after it.
