---
description: Six comparisons give a wrong answer: `not between` with a NULL limit, a count per row over columns of different types, a join on a bare text column, a JSON value that changes from 1 to true, `in` and `group by` that take JSON 1 and true for the same value, and a `collate` on the value side.
architecture: docs/types-collations.md, docs/sql-select.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Comparisons that ignore a collation, a type or an empty limit

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| `not between` leaves out rows when one limit is NULL, and a check with `between` accepts rows it should refuse. | Optional limits in the data. | small |
| A count for each row shows the row twice and splits its count. | Rows linked by columns of different types or collations. | small |
| A join on a bare text column counts any text as true, even `'0'`. `where` gives the right answer. | Yes and no stored as text. | small |
| Changing a JSON value from 1 to true counts as no change, so views and watchers keep the old value. | JSON or mixed-type columns. | small |
| `in`, `exists` and `group by` take the JSON values 1 and true (0 and false) for the same value; `=`, `<`, a join and `distinct` keep them apart. | JSON columns that mix numbers and booleans. | small |
| A `collate` on the value side of a comparison is ignored in one check, and matching rows are lost. | Writing it there on a column that also has declared limits. | small |

**Where to look:** packages/quereus/src/runtime/emit (between, join conditions), src/util (comparison), src/planner (decorrelation, value ranges). This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**`not between` with one limit NULL**

```sql
select 0 between 1 and null as a, 0 not between 1 and null as b, 20 between null and 10 as c;
-- today: null, null, null
-- expected: false, true, false

create table t (id integer primary key, v integer, lo integer null, hi integer null, check (v between lo and hi));
insert into t values (1, 0, 1, null);
-- today: accepted
-- expected: refused
```

**A count for each row shows the row twice**

```sql
create table p (id integer primary key, name text collate nocase);
create table c (id integer primary key, pname text);
insert into p values (1, 'bob');
insert into c values (1, 'Bob'), (2, 'bob');
select p.id, (select count(*) from c where c.pname = p.name) as n from p;
-- today: (1, 1), (1, 1)
-- expected: (1, 2)
```

**A join on a bare text column**

```sql
create table a (id integer primary key);
create table b (id integer primary key, flag text);
insert into a values (1);
insert into b values (1, '0');
select a.id from a join b on b.flag;
-- today: 1
-- expected: no rows, as for `select a.id from a cross join b where b.flag`
```

**Changing a JSON value from 1 to true**

```sql
create table t (id integer primary key, v json);
insert into t values (5, '1');
create materialized view mv as select id, v from t;
update t set v = 'true' where id = 5;
select v from mv;
-- today: 1
-- expected: true
```

**JSON 1 and true in a list, a subquery and a group** (run on the tree of 2026-12-29)

```sql
create table u (id integer primary key, a json);
create table v (k json primary key);
insert into u values (1, 'true'), (2, '1'), (3, 'false'), (4, '0');
insert into v values ('1');
select id from u where a = '1';                                    -- 2, which is right
select id from u where a in ('1');                                 -- today: 1 and 2; expected: 2
select id from u where a in (select k from v);                     -- the same
select id from u where exists (select 1 from v where v.k = u.a);   -- the same
select a, count(*) as n from u group by a;
-- today: (true, 2), (false, 2). Expected: four groups of 1, as `select distinct a from u` returns four rows
```

For `in`, the cause is in packages/quereus/src/runtime/emit/subquery.ts: `drainMembershipSet`, the streaming path and the literal list compare with `compareSqlValuesFast`, which orders a boolean among the numbers, and not with the comparison of the JSON type. The plan for `exists` and the group key were not traced. It is one class with the row above: JSON values compared by storage class. The optimizer already compares as the JSON type does, so on a column with `check (a in ('1'))`, which accepts true today, `where a < '1'` returns nothing although true is stored and sorts before 1.

**A `collate` on the value side of a comparison**

```sql
create table t (id integer primary key, x text check (x in ('Open', 'Closed')));
insert into t values (1, 'Open');
select id from t where x = 'open' collate nocase;
-- today: no rows
-- expected: 1
```
