---
description: The date functions take `localtime` and `utc` as one setting for the whole call and not as steps in their order, so "local midnight in UTC" gives midnight UTC, sometimes of the wrong day.
architecture: docs/datetime.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0; v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Date modifiers are not applied in their order

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Of `localtime` and `utc`, only the last one counts, and it is applied before all other modifiers. | `datetime(x, 'localtime', 'start of day', 'utc')`, the usual SQLite way to find where the local day begins. | small |

# Reproduction

**The beginning of the local day**

Run with `TZ=America/Phoenix` (UTC-7).

```sql
select datetime('2024-06-16T03:00:00Z', 'localtime', 'start of day', 'utc');
-- today: 2024-06-16 00:00:00
-- expected, and what SQLite gives: 2024-06-15 07:00:00
select datetime('2024-06-16T03:00:00Z', 'start of day', 'localtime');
-- today: 2024-06-15 00:00:00
-- expected, and what SQLite gives: 2024-06-15 17:00:00
```

**Where to look** (lines of v6.4.0): `classifyArgs` in packages/quereus/src/func/builtins/datetime.ts l.381 keeps the zone apart from the other modifiers; `processStrictArgs` does the same. (After v6.4.0 both are in `sortModifiers` and `applySortedModifiers`.) docs/datetime.md says that modifiers are "applied sequentially", and in its part on time zones that the zone holds for the whole calculation. One of the two has to change. If the zone stays one setting, a call with both words should be refused.

**Beside it:** `backlog/bug-built-in-functions-give-wrong-values-for-ordinary-input`.

Start with a test that shows the fault on the current version.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
