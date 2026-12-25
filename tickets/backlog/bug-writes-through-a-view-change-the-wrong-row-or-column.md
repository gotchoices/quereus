---
description: An insert, update or delete through a view, a union view or a chain of named queries can change a row the view does not show, write a different column, or ignore a clause, and still report success.
architecture: docs/view-updateability.md
difficulty: hard
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Writes through a view change the wrong row or column

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| An upsert through a view changes the wrong column, or a row the view hides. | `on conflict do update` on a view with renamed columns or a filter. | medium |
| A delete or update through a named query that reads another named query changes every row, or none. | Such a chain with a subquery that refers back to the row. | medium |
| Adding a row through a join view ignores the other conditions of the join, so the row is stored but the view never shows it. | A join view with an extra condition in its `on`. | medium |
| Copying a value from a parent through a self-joined view copies the value of the row itself. | Self-joined views where only one side has an alias. | small |
| A lateral join that writes does so for the first row only and reports success. | People who try to write once per row this way. A clear refusal is enough. | small |
| `on conflict` on an insert through a join or union view is ignored, so a duplicate fails with a confusing message. | Upserts through such a view. | small |

**Where to look:** packages/quereus/src/planner/mutation (single-source, join, set-operation and lateral targets), and named queries as a write target. This names the area; the cause was not traced here.

**Beside it:** `implement/bug-deleting-through-a-grouped-join-view-removes-rows-it-does-not-show`, `backlog/bug-join-view-insert-or-ignore-keeps-half-a-row`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**An upsert through a view changes the wrong column, or a row the view hides**

```sql
create table docs (id integer primary key, title text null, title_v2 text null);
insert into docs values (1, 'old', 'A');
create view v as select id, title_v2 as title from docs;
insert into v (id, title) values (1, 'B') on conflict (id) do update set title = excluded.title;
select * from docs;
-- today: (1, null, 'A')
-- expected: (1, 'old', 'B')
```

```sql
create table docs (id integer primary key, status text, qty integer);
insert into docs values (1, 'closed', 1);
create view v as select * from docs where status = 'open';
insert into v (id, qty) values (1, 5) on conflict (id) do update set qty = excluded.qty;
select qty from docs;
-- today: 5
-- expected: 1, or an error
```

**A delete or update through a named query that reads another named query**

```sql
create table ml (id integer primary key, color text);
create table z (id integer primary key, a_id integer);
insert into ml values (1, 'r'), (2, 'g'), (3, 'b');
insert into z values (1, 1);
with a as (select * from ml), t as (select * from a where exists (select 1 from z where z.a_id = a.id))
delete from t;
select id from ml;
-- today: no rows (`select * from t` gives only row 1); `update t set color = 'X'` changes all three rows
-- expected: 2, 3
-- with z holding (10, 1) instead of (1, 1), today: nothing is deleted
```

**Adding a row through a join view ignores the other conditions of the join**

```sql
create table a (id integer primary key);
create table pref (pid integer primary key default (coalesce((select max(pid) from pref), 0) + mutation_ordinal()), aid integer, kind text null, val text null);
insert into a values (1);
create view v as select a.id as id, p.val as pval from a left join pref p on p.aid = a.id and p.kind = 'color';
update v set pval = 'red' where id = 1;
select * from pref;
select * from v;
-- today: (1, 1, null, 'red'), and the view still shows (1, null); each repeat adds a row
-- expected: kind is 'color' and the view shows (1, 'red'), or the write is refused
```

**Copying a value from a parent through a self-joined view**

```sql
create table node (id integer primary key, pid integer null, name text);
insert into node values (1, null, 'root'), (5, 1, 'kid');
create view v as select child.id as id, child.name as name, node.name as pname from node child join node on child.pid = node.id;
update v set name = pname where id = 5;
select name from node where id = 5;
-- today: 'kid'
-- expected: 'root' (which it is when both sides have an alias)
```

**A lateral join that writes does so for the first row only**

```sql
create table src (id integer primary key);
create table dst (id integer primary key, v integer null);
insert into src values (1), (2), (3);
select s.id, w.id as w from src s cross join lateral (insert into dst (id) values (s.id) returning id) w;
select id from dst;
-- today: the query gives (1, 1), (2, 1), (3, 1), and dst holds only 1
-- expected: dst holds 1, 2, 3, or the statement is refused
```

**`on conflict` on an insert through a join or union view is ignored**

```sql
create table Core (id integer primary key, name text null);
create table Detail (id integer primary key, note text null);
create view V as select c.id, c.name, d.note from Core c join Detail d on c.id = d.id;
insert into V (id, name, note) values (1, 'a', 'b') on conflict do nothing;
insert into V (id, name, note) values (1, 'a', 'b') on conflict do nothing;
-- today, at the second insert: UNIQUE constraint failed: Core PK.
-- expected: accepted, and the row stays as it is
```
