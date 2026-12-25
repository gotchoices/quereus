---
description: `default 'x' collate nocase` silently loses the collation, so near-duplicates are accepted. A tag such as `scale = 1.5` is stored as text, while `-1.5` is a number.
architecture: docs/sql-ddl.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# The parser drops a collation after a default, and reads a decimal tag as text

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| `default 'x' collate nocase` silently loses the collation. | The two clauses in this order. The parser takes `collate` as part of the default's expression. | small |
| A tag such as `scale = 1.5` is stored as text, while `-1.5` is a number. | People who read decimal tags. A database that already holds the text keeps it until the tag is written again. | small |

**Where to look:** packages/quereus/src/parser (column constraints, tag values). This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**`default 'x' collate nocase` loses the collation**

```sql
create table u (id integer primary key, name text default 'x' collate nocase unique);
insert into u values (1, 'Bob');
select count(*) from u where name = 'BOB';
insert into u values (2, 'bob');
-- today: 0, and the second insert is accepted
-- expected: 1, and a UNIQUE error, as with `collate nocase default 'x'`
```

**A positive decimal tag is stored as text**

```sql
create table t (id integer primary key) with tags (scale = 1.5, offset_x = -1.5);
select tags from schema() where name = 't';
-- today: {"scale":"1.5","offset_x":-1.5}
-- expected: {"scale":1.5,"offset_x":-1.5}
```
