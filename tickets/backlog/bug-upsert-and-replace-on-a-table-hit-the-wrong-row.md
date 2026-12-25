---
description: Two conflict clauses act on a row they should not. `on conflict (email) do update` treats two empty emails as equal, and `insert or replace` of a row that is its own parent deletes the row or clears its parent.
architecture: docs/sql-dml.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Upsert and replace on a table hit the wrong row

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| `on conflict (email) do update` treats two NULL emails as equal, so another row is changed or the new row is dropped. | Tables with a unique column that may be NULL, when the insert conflicts on a different key. | small |
| `insert or replace` of a row whose foreign key points to itself deletes the row or clears its parent. | Trees whose top-level rows point to themselves. | medium |

**Where to look:** packages/quereus/src/runtime/emit (insert and its conflict clauses), the foreign-key actions that run on a replaced row. This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**Two NULLs count as equal in `on conflict (email)`**

```sql
create table u (id integer primary key, email text null unique, name text);
insert into u values (1, null, 'Ann');
insert into u values (1, null, 'Bob') on conflict (email) do update set name = excluded.name;
select * from u;
-- today: (1, null, 'Bob'), no error; with `do nothing` the new row is dropped without an error
-- expected: UNIQUE error on the primary key, and (1, null, 'Ann') unchanged
```

```sql
create table t (id integer primary key, a text null unique, b text unique);
insert into t values (1, null, 'x');
insert into t values (2, null, 'x') on conflict (a) do update set b = 'changed';
select * from t;
-- today: (1, null, 'changed'); row 2 is not stored
-- expected: UNIQUE error on b, and (1, null, 'x') unchanged
```

**`insert or replace` of a row that is its own parent**

```sql
create table node (id integer primary key, pid integer null references node(id) on delete cascade, name text);
insert into node values (1, 1, 'old');
insert or replace into node values (1, 1, 'new');
select * from node;
-- today: no rows
-- expected: (1, 1, 'new')
-- with `on delete set null` or `on delete set default`, today: pid is NULL
```
