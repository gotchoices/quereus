---
description: Four queries lose or keep rows because the plan relies on a fact that is not true at that point: an ascending key that is read from high to low, unique rows that are not unique, a parent that has not arrived yet, or a filter moved before the grouping.
architecture: docs/optimizer-fd.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# The planner trusts a key, an order or a reference that does not hold

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| A join to a grouped query loses almost every row when the group key is read from high to low. | Grouping over `order by key desc limit n`, or over a table with a descending key, and joining the result. | small |
| While a child row waits for its parent inside a transaction, a search for rows without a parent finds none. | Loading children first and then looking for missing parents. | medium |
| `distinct` over the rows returned by an update or delete keeps duplicates. | Reading back changed rows without the key. | small |
| A filter on a group can run before the grouping and give counts that are too low. | Grouping on a case-insensitive column and filtering by exact spelling. | small |

**Where to look:** packages/quereus/src/planner (physical properties, key and order claims, predicate push-down). This names the area; the cause was not traced here.

**Beside it:** `backlog/debt-nothing-checks-advertised-row-order`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**A join to a grouped query whose group key is read from high to low**

```sql
create table days (day integer primary key);
create table log (day integer, id integer, primary key (day desc, id));
insert into days values (1), (2), (3);
insert into log values (1, 1), (2, 1), (3, 1);
select d.day, g.n from days d left join (select day, count(*) as n from log group by day) g on g.day = d.day;
-- today: (1, null), (2, null), (3, 1)
-- expected: (1, 1), (2, 1), (3, 1)
```

**A child row that waits for its parent**

```sql
pragma foreign_keys = true;
create table parent (id integer primary key, v text null);
create table child (id integer primary key, pid integer not null references parent(id));
begin;
insert into child values (1, 77);
select c.pid from child c where not exists (select 1 from parent p where p.id = c.pid);
select c.pid from child c join parent p on p.id = c.pid;
-- today: the first query finds nothing, the second gives 77
-- expected: the first gives 77, the second nothing
```

**`distinct` over the rows returned by an update or delete**

```sql
create table t (id integer primary key, category text, n integer);
insert into t values (1, 'a', 0), (2, 'a', 0), (3, 'b', 0);
with d as (delete from t returning category) select distinct category from d;
-- today: a, a, b
-- expected: a, b
```

**A filter on a group runs before the grouping**

```sql
create table t (id integer primary key, b text collate nocase);
insert into t values (1, 'abc'), (2, 'ABC');
select b, count(*) as n from t group by b;
select b, count(*) as n from t group by b having b = 'ABC' collate binary;
-- today: the first query gives one group with n = 2, the second gives ('ABC', 1)
-- expected: the second gives that group with n = 2, or no row; `having b like 'A%'` does the same
```
