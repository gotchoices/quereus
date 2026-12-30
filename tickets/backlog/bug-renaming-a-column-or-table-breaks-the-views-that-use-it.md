---
description: A rename rewrites the text of views, checks and assertions. In four cases it rewrites too much or too little: the object fails afterwards, or reads another column without an error.
architecture: docs/sql-alter-rename.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Renaming a column or table breaks the views and assertions that use it

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Renaming a column to a name that another table in the same view or check also has can make the expression read that other table. | Views that use the column without a table name. | medium |
| Renaming a column breaks views and assertions that name it only in `using (…)`. A broken assertion blocks every later write. | Joins with `using`. | medium |
| Renaming a table breaks views and assertions that select `t.*` from it. | `t.*` without an alias. | small |
| Renaming a column also rewrites an `order by` that means a result name, so a view returns other rows or stops working. | A view whose result name equals a stored column's name. | medium |

**Where to look:** packages/quereus/src/schema (the rename rewriters for columns and tables). This names the area; the cause was not traced here.

**Beside it:** `backlog/bug-column-verbs-capture-bare-ref-through-unaskable-source`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**A new column name that another table in the same check also has**

```sql
create table u (k integer primary key, y integer);
create table t (id integer primary key, x integer, check (exists (select 1 from u where u.k = x)));
insert into u values (1, 99);
alter table t rename column x to y;
insert into t values (2, 1);
insert into u values (7, 7);
insert into t values (4, 5);
-- today: (2, 1) is refused and (4, 5) is accepted, because the check now compares u.k with u.y
-- expected: (2, 1) is accepted and (4, 5) is refused
```

**A column that is named only in `using (…)`**

```sql
create table a (id integer primary key, k integer null);
create table b (id integer primary key, k integer null, w integer null);
create table other (id integer primary key);
insert into a values (1, 10);
insert into b values (1, 10, 5);
create view v as select a.id, b.w from a join b using (k);
create assertion chk check (not exists (select 1 from a join b using (k) where b.w < 0));
alter table a rename column k to k2;
select * from v;
insert into other values (1);
-- today: the select fails with `USING column not found on left side of join: k`, and so does every later insert, also into other tables
-- expected: (1, 5), and the insert succeeds
```

**`t.*` after the table is renamed**

```sql
create table t (id integer primary key, uid integer);
insert into t values (1, 10);
create view v as select t.* from t;
alter table t rename to t2;
select * from v;
-- today: Table 't' not found in FROM clause for qualified SELECT *
-- expected: (1, 10)
-- an assertion with `select t.* from t` makes every later insert fail in the same way
```

**An `order by` that means a result name**

```sql
create table t (id integer primary key, x integer);
insert into t values (1, 1), (2, 2), (3, 3);
create view v as select id, -x as x from t order by x limit 1;
select id from v;
alter table t rename column x to y;
select id from v;
-- today: 3 before the rename, 1 after it
-- expected: 3 both times
```

The same happens when another key is a column that is not selected, and when the name stands inside an expression: `select -a as a from t order by a, c` is saved as `order by b, c` after `rename column a to b` (added 2026-12-29 by `bug-sorting-by-an-alias-and-an-unselected-column-fails-or-sorts-wrongly`, which made such a name mean the output column; run on the working tree of that day). Site: the `orderBy` visit for a `select` in `visitColumnRename` (`packages/quereus/src/schema/rename/column-rename.ts`) treats a bare name as a source column without asking whether the select list has an output column of that name. The rule to follow is in `docs/sql-select.md` § 3.5.
