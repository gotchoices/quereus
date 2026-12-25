---
description: Making a column required fills the empty cells with a default that nobody checks against the foreign keys and checks of the table, and changing a column's type leaves computed columns with their old values.
architecture: docs/sql-alter.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Changing a column leaves values that break the rules of its table

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Making a column required fills empty cells with a default that breaks a foreign key or a check, and later queries trust the broken rule. | A default that points to no parent, or that fails the check. | small |
| Changing the type of a column leaves computed columns that read it with their old values. | Stored computed columns. | medium |

**Where to look:** packages/quereus/src/schema and src/vtab (alter column), the store modules' own alter paths. This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**Making a column required fills in a default that breaks a foreign key or a check**

```sql
pragma foreign_keys = on;
create table owners (id integer primary key);
create table item (id integer primary key, owner_id integer null default 0 references owners(id));
insert into item values (1, null);
alter table item alter column owner_id set not null;
select owner_id from item;
select item.id from item join owners on owners.id = item.owner_id;
-- today: owner_id is 0, there is no owner 0, and the join still returns 1
-- expected: the change is refused
```

```sql
create table c (id integer primary key, x integer null default 0 check (x > 0));
insert into c values (1, null);
alter table c alter column x set not null;
select x from c;
select id from c where x = 0;
-- today: x is 0, and the last query finds nothing
-- expected: the change is refused
```

**Computed columns keep their old values**

```sql
create table t (id integer primary key, a integer null default 5, g integer generated always as (coalesce(a, 0) * 2) stored);
insert into t (id, a) values (1, null);
alter table t alter column a set not null;
select a, g from t;
-- today: (5, 0)
-- expected: (5, 10)
```

```sql
create table t (id integer primary key, a text, g integer generated always as (length(cast(a as text))) stored);
insert into t (id, a) values (1, '007');
alter table t alter column a set data type integer;
select a, g, length(cast(a as text)) as fresh from t;
-- today: (7, 3, 1)
-- expected: (7, 1, 1)
```
