---
description: `lead(x, 1, x)` gives the last rows another row's value, and `last_value` gives rows with equal sort values different answers under the default window; a total over a value-based window sometimes leaves out the rows whose sort value is NULL.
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
| A RANGE frame that is unbounded on one side leaves out the NULL-keyed rows on that side when no numeric row is in the frame, and includes them otherwise. | `range between unbounded preceding and n preceding` with NULLs first, or `n following and unbounded following` with NULLs last. | small |

**Where to look:** packages/quereus/src/runtime/emit/window.ts (l.487, 523, 1309, 1489), packages/quereus/src/func/builtins/builtin-window-functions.ts. This names the area; the cause was not traced here.

**Beside it:** `bug-a-windowed-total-takes-four-times-as-long-for-twice-the-rows` (same loop) has landed; its review added the third row.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**`lead` with a column as its default**

```sql
create table t (id integer primary key, val integer);
insert into t values (1, 10), (2, 20), (3, 30);
select id, lead(val, 1, val) over (order by id) as n from t;
-- today: 20, 30, 20
-- expected: 20, 30, 30
select id, lead(val, 3, val) over (order by id) as n from t;
-- today: No row context found for column val
-- expected: 10, 20, 30
```

**`last_value` over equal sort values**

```sql
create table t (k integer, id integer, primary key (k, id));
insert into t values (1, 1), (1, 2), (2, 3);
select id, last_value(id) over (order by k) as lv from t;
-- today: 1, 2, 3
-- expected: 2, 2, 3
```

**NULL sort values in a RANGE frame that is unbounded on one side**

```sql
create table t (id integer primary key, k integer null, v integer);
insert into t values (1, null, 4), (2, 5, 3), (3, 6, 1), (4, 8, 2);
select id, sum(v) over (order by k range between unbounded preceding and 2 preceding) as s from t order by id;
-- today: 4, null, null, 8
-- expected: 4, 4, 4, 8
select id, sum(v) over (order by k nulls last range between 2 following and unbounded following) as s from t order by id;
-- today: 4, 6, 6, null
-- expected: 4, 6, 6, 4
```

Seen by a run on 2026-12-30. Row 4 of the first query already counts the NULL row (8 = 4 + 3 + 1), so rows 2 and 3 disagree with it. The cause is `rangeOffsetEnd` returning -1, and `rangeOffsetStart` returning `totalRows`, when no numeric row qualifies: the bound then passes over the NULL rows as well. The bound belongs next to them instead (the last row before the first numeric one, and the first row after the last numeric one). A frame with an offset on both sides stays empty under that rule. `docs/window-functions.md` (section "Frame Specifications") says only that NULL rows are outside `[v - n, v + m]`; it should say what an unbounded side does.
