---
description: Four faults in writes that replace a row, fill in a default or change a key. A row can be deleted although the row that should replace it is never stored, an update can write a row it has already replaced and delete another one for it, a computed column can keep the value of an empty cell, and changing all keys of a tree leaves links to rows that no longer exist.
architecture: docs/runtime-dml.md
difficulty: hard
repro: each row below was shown by a run on v6.3.0; v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Declared conflict actions and key changes lose rows

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| A row that one unique column replaces is deleted, although a second unique column then keeps the new row out. | Tables with two unique columns, one declared `on conflict replace`. An upsert on the other column does it too. | medium |
| An update that replaces rows goes on to write a row it has already replaced, and replaces another one with it. Child rows of a row that should have stayed are deleted by the cascade. | Persistent and isolated tables with a column declared `unique on conflict replace`. The in-memory module is right. | small |
| When `insert or replace` fills an empty required column with its default, a computed column that reads it keeps the value for NULL, or the insert fails with a false NOT NULL error. | Tables with a stored computed column over a column that has a default. | medium |
| Changing the keys of several rows of a tree at once undoes the `on update cascade` of rows further down. The commit then stores links to rows that no longer exist. | Renumbering a table that refers to itself. | medium |

# Reproduction

**A replaced row is deleted and the new one is not stored**

```sql
create table t (id integer primary key, a text unique on conflict replace, b text unique on conflict ignore);
insert into t values (1, 'a1', 'b1'), (2, 'a2', 'b2');
insert into t values (3, 'a1', 'b2');
select id from t;
-- today: 2, without an error
-- expected: 1, 2
-- with b declared only `unique`, `on conflict (b) do nothing` and `on conflict (b) do update` lose row 1 in the same way
```

**An update writes a row it has already replaced**

`store` is `@quereus/store`'s module over any key-value provider.

```sql
pragma foreign_keys = on;
create table p (id integer primary key, n integer unique on conflict replace) using store;
create table c (cid integer primary key, pid integer references p(id) on delete cascade) using store;
insert into p values (1, 1), (2, 2), (3, 3);
insert into c values (10, 1), (20, 2), (30, 3);
update p set n = n + 1;
select id, n from p order by id;
select cid, pid from c order by cid;
-- today: p is (1, 2), (2, 3), (3, 4) and c is (10, 1)
-- expected, and right on the in-memory module: p is (1, 2), (3, 4) and c is (10, 1), (30, 3)
```

**A computed column keeps the value for NULL**

```sql
create table t (id integer primary key, a integer not null default 5, b integer null generated always as (a * 2) stored);
insert or replace into t (id, a) values (1, null);
select a, b from t;
-- today: (5, null)
-- expected: (5, 10)
-- with b declared `not null`, today: NOT NULL constraint failed: t.b
```

**Changing all keys of a tree**

```sql
pragma foreign_keys = true;
create table t (id integer primary key, pid integer null, foreign key (pid) references t(id) on update cascade);
insert into t values (1, null);
insert into t values (2, 1);
insert into t values (3, 2);
update t set id = id + 100;
select id, pid from t order by id;
-- today: (101, null), (102, 1), (103, 2)
-- expected: (101, null), (102, 101), (103, 102)
-- `on update set null` goes wrong in the same way
```

**Where to look** (lines of v6.4.0):

- Replaced and not stored: each unique column deletes its row before the later ones have decided, in packages/quereus/src/vtab/memory/layer/manager.ts l.1189, packages/quereus-store/src/common/store-table-constraints.ts l.299 and packages/quereus-isolation/src/isolated-table.ts l.2289.
- Written again: an update of a key that no longer has a row is taken for an insert, in packages/quereus-store/src/common/store-table.ts l.531 and packages/quereus-isolation/src/isolated-table.ts l.1547. A test in isolation-layer.spec.ts (l.900) expects the present behaviour.
- Computed column: the default is filled in after the computed columns, in packages/quereus/src/runtime/row-constraints.ts l.269.
- Keys of a tree: each row is written whole as it was before the statement, in packages/quereus/src/runtime/emit/update.ts l.97.

**Beside it:** `backlog/bug-upsert-and-replace-on-a-table-hit-the-wrong-row`, `backlog/bug-not-null-default-substitution-invisible-to-later-column`, `backlog/bug-replace-of-referenced-parent-row-skips-restrict`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.
