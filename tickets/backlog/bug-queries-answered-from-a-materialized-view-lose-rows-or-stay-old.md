---
description: When a query is answered from a materialized view and not from its table, it can lose rows or read the wrong column, and a prepared query keeps reading a view that has been dropped.
architecture: docs/mv-query-rewrite.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Queries answered from a materialized view lose rows or stay old

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| ~~A subquery that depends on the outer row returns wrong or missing rows when it is answered from a materialized view.~~ Fixed by `distinct-reaches-materialized-view-substitution`; the example below gives the expected rows on 2026-12-31. | A filtered materialized view and a column name that both tables share. | small |
| After a materialized view with a range filter is made, wider queries can lose rows. | Such a view on a case-insensitive or duration column, or with quoted number limits. | small |
| ~~A prepared query keeps reading a materialized view after the view is dropped or detached.~~ No longer fails: both forms of the example below gave the expected rows on 2026-12-31. | Programs that keep queries prepared while the views change. | small |

**Where to look:** packages/quereus/src/planner (materialized-view rewrite), the dependencies a prepared statement records. This names the area; the cause was not traced here.

**Beside it:** `backlog/debt-mv-join-rewrite-ignores-body-where`. The remaining row is the fault of `backlog/bug-a-query-answered-from-a-stored-view-misses-rows-the-view-lacks`, which names the code.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**A subquery that depends on the outer row**

```sql
create table projects (id integer primary key, name text);
create table tasks (id integer primary key, project_id integer, title text, status text);
insert into projects values (1, 'P1'), (2, 'P2');
insert into tasks values (10, 1, 'a', 'open'), (11, 2, 'b', 'open'), (12, 2, 'c', 'done');
create materialized view open_tasks as select id, project_id, title, status from tasks where status = 'open';
select p.id, (select t.title from tasks t where t.project_id = p.id and t.status = 'open' limit 1) as title from projects p order by p.id;
-- today: (1, null), (2, null)
-- expected: (1, 'a'), (2, 'b'), as without the materialized view
```

**A wider query after a view with a range filter**

```sql
create table t (id integer primary key, name text collate nocase, note text null);
insert into t (id, name) values (1, 'dog'), (2, 'Zed'), (3, 'Alice');
create materialized view v as select id, name from t where name >= 'M';
select id, name from t where name >= 'c' order by id;
-- today: (2, 'Zed')
-- expected: (1, 'dog'), (2, 'Zed')
```

```sql
create table t (id integer primary key, x integer, note text null);
insert into t (id, x) values (1, 9), (2, 10), (3, 5);
create materialized view v as select id, x from t where x >= '10';
select id, x from t where x >= '9' order by id;
-- today: (2, 10)
-- expected: (1, 9), (2, 10)
```

**A prepared query after the view is detached or dropped**

```js
await db.exec('create table sales (id integer primary key, customer_id integer not null, amt integer not null)');
await db.exec('insert into sales values (1, 7, 10), (2, 7, -3), (3, 9, 5)');
await db.exec('create materialized view recent as select id, customer_id, amt from sales where amt > 0');
const stmt = db.prepare('select customer_id, amt from sales where amt > 0');
for await (const r of stmt.iterateRows()) { /* run it once */ }
await db.exec('alter table recent drop maintained');
await db.exec('insert into sales values (5, 8, 99)');
for await (const r of stmt.iterateRows()) console.log(r);
// today: [7, 10], [9, 5]
// expected: also [8, 99]
// with `drop table recent` in place of `alter table`, today: Module 'memory' connect failed for table 'recent'
```
