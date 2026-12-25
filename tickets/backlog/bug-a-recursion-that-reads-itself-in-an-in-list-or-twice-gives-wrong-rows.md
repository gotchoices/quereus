---
description: A recursive query that tests its own rows with `in (…)` keeps using the answer of the first round, and one that names itself twice in a step returns wrong rows.
architecture: docs/sql-select-cte.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A recursion that reads itself in an `in` list, or twice, gives wrong rows

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| A recursive query that tests its own rows with `in (…)` keeps using the first round's answer. `exists` works. | Recursion with a combined condition. | small |
| A recursive query that names itself twice in one step returns wrong rows. | Joining a recursion to itself. A clear refusal is enough. | small |

**Where to look:** packages/quereus/src/runtime/emit (recursive with), the cache of an `in` subquery. This names the area; the cause was not traced here.

**Beside it:** `backlog/bug-recursive-leg-nested-with-freezes-working-table`, `implement/bug-a-query-under-with-recursive-that-does-not-name-itself-gives-wrong-rows`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**A recursive query that tests its own rows with `in (…)`**

```sql
with recursive c(n, hit) as (
  select 1, 0
  union all
  select c.n + 1, c.n in (select n from c) from c where c.n < 4
)
select hit from c order by n;
-- today: 0, true, false, false
-- expected: 0, true, true, true
```

**A recursive query that names itself twice in one step**

```sql
create table e (a integer, b integer, primary key (a, b));
insert into e values (1, 2), (2, 3);
with recursive r(a, b) as (
  select a, b from e
  union
  select x.a, y.b from r x join r y on x.b = y.a
)
select * from r;
-- today: (1, 2), (2, 3)
-- expected: also (1, 3), or a refusal
```
