---
description: Five small faults in built-in functions: `trim` with a hyphen among its characters, variance of equal or large numbers, a duration divided by 7, text lengths with emoji, and `date(x)` for the last day of the year 9999.
architecture: docs/functions.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Built-in functions give wrong values for ordinary input

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| `trim(code, ' -_')` also removes letters and digits, because the hyphen is read as a range. | Trimming a set of characters with a hyphen in the middle. | small |
| Variance and standard deviation come out negative, NULL or as noise. | Equal decimals, or large numbers close together, such as timestamps. Use a running mean (Welford). | small |
| A duration divided by 7 is NULL, because the result is not a whole number of seconds. | Working out an average duration. | small |
| `length`, `instr`, `lpad` and `rpad` count an emoji as two characters and `substr` counts one, so text is cut in the wrong place. | Combining them on text with emoji. Decide one unit and use it in all. | small |
| `date(x) = '9999-12-31'` finds nothing. | Using that date for "no end". | small |

**Where to look:** packages/quereus/src/func/builtins/string.ts (`trimWithChars` l.127-131 builds a character class), aggregate.ts, datetime.ts and timespan.ts beside it, packages/quereus/src/types. This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
