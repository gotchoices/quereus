---
description: `lead(x, 1, x)` gives the last rows another row's value, and `last_value` gives rows with equal sort values different answers under the default window.
architecture: docs/window-functions.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# `lead` with a column as default, and `last_value` over ties, are wrong

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| `lead` with a column as its default gives the last rows another row's value. | `lead(x, 1, x)`; read `lag` with it. | small |
| `last_value` gives rows with equal sort values different answers. | The default window with ties: it ends at the last row with an equal sort value. | small |

**Where to look:** packages/quereus/src/runtime/emit/window.ts (l.487, 523, 1309, 1489), packages/quereus/src/func/builtins/builtin-window-functions.ts. This names the area; the cause was not traced here.

**Beside it:** `implement/bug-a-windowed-total-takes-four-times-as-long-for-twice-the-rows` (same loop).

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
