---
description: Three faults in writes through a view. An insert of several rows into a union view silently drops the row that fits no part, a subquery that sorts by its own result name is not sorted, and an optional row is not created although its flag says so.
architecture: docs/view-updateability.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0; v6.4.0 has the same code by reading
severity: data-loss
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A write through a view drops a row or ignores a sort

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| An insert of several rows into a `union all` view drops a row that fits no part of the view, without an error, when another row of the insert fits one. Alone, the same row gives an error. | Views that join tables by a constant column, with a mistyped value in it. | small |
| In an update or delete through a view, a subquery that sorts by its own result name is not sorted when the view has a column of that name. `limit 1` then takes any row. | Taking the first or latest value, with a result name equal to the column it fills. | small |
| An insert through an outer-join view with the existence flag `true` does not create the optional row when all its values are NULL. | Views with `exists right as`. Leaving the column out works. | small |

# Reproduction

**A row that fits no part of a union view**

```sql
create table PA (id integer primary key, x integer);
create table PB (id integer primary key, x integer);
create view PV as select id, x, 'A' as src from PA union all select id, x, 'B' as src from PB;
insert into PV (id, x, src) values (8, 80, 'zzz'), (9, 90, 'A');
select * from PV;
-- today: (9, 90, 'A'), no error
-- expected: the error that row 8 gives alone (`the supplied values are consistent with no writable leg`), and nothing stored
```

**A subquery that sorts by its own result name**

```sql
create table base (id integer primary key, label text null);
create table docs (vid integer, title text, primary key (vid, title desc));
create view v as select id, label from base;
insert into base values (1, 'z');
insert into docs values (1, 'b'), (1, 'a'), (1, 'c');
update v set label = (select d.title as label from docs d where d.vid = id order by label limit 1) where id = 1;
select label from base;
-- today: 'c'
-- expected: 'a', as for `update base set …`, or with another result name
```

The same place has a second fault (added 2026-12-29 by the review of `bug-a-union-that-ends-in-limit-with-a-parameter-is-refused`; run at that commit). The last `order by`, `limit` and `offset` of a compound subquery are rewritten as if they saw the tables of its first part. They do not: a column with a table name there belongs to the enclosing query. When the first part reads the view's own table, the reference is left as it was and the write fails. Nothing is stored.

```sql
create table orders (id integer primary key, amount integer);
create table returns (id integer primary key, amount integer);
insert into orders values (1, 10), (2, 20), (3, 30);
insert into returns values (3, 30), (4, 40);
create view v as select id, amount, (select amount from orders union all select amount from returns order by abs(amount - orders.amount - 9), amount limit 1) as near from orders;
select * from v; -- works: near is 20, 30, 40
update v set amount = 21 where near = 30;
-- today: error `orders.amount isn't a column`
-- expected: row 2 is updated. It is, in this shape, when the two parts of the union are swapped
```

**An optional row whose values are all NULL**

```sql
create table parent (pp integer primary key default (coalesce((select max(pp) from parent), 0) + mutation_ordinal()), pv integer null);
create table child (cc integer primary key, pr integer null references parent(pp), cv integer null);
create view v as select c.cc as cc, c.cv as cv, p.pv as pv, hasIt from child c left join parent p on p.pp = c.pr exists right as hasIt;
insert into v (cc, cv, pv, hasIt) values (1, 10, null, true);
select count(*) from parent;
select hasIt from v;
-- today: 0, false
-- expected: 1, true, as when pv is left out of the insert
```

**Where to look** (lines of v6.4.0):

- Union view: `buildFlaglessInsert` checks only whether the whole statement fits nowhere, in packages/quereus/src/planner/mutation/set-op.ts l.1970. docs/vu-setops.md promises "an error, not a silent no-op".
- Sort: `order by` is rewritten without the result names of the select, in packages/quereus/src/planner/mutation/scope-transform.ts l.751.
- Optional row: the test for "all values NULL" does not look at the flag, in packages/quereus/src/planner/mutation/multi-source.ts l.752.

**Beside it:** `backlog/bug-writes-through-a-view-change-the-wrong-row-or-column`, `backlog/3-view-returning-existence-flag-write`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.
