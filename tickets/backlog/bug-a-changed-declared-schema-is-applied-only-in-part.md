---
description: Applying a changed declaration to an existing database leaves out some of the changes without saying so, so an old and a new database with the same declaration behave differently. Seed rows can also land in the wrong columns.
architecture: docs/schema-declarative.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A changed declared schema is applied only in part

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Seed rows are stored in the wrong columns. | A seed with a column list, or a seed without one after a column was added in the middle. | small |
| Taking `null` or `not null` out of a declared column changes nothing in an existing database, but does in a new one. | Upgrades by declared schema. | small |
| Changing what a key does on conflict is silently ignored. | A declared key with `on conflict`. | medium |
| An index that the declaration moves to another table is not moved, so the new table accepts duplicates. | An index that keeps its name and columns and changes its table. | small |

**Where to look:** packages/quereus/src/schema/schema-differ.ts and its callers, the seeding of a declared schema. This names the area; the cause was not traced here.

**Beside it:** `implement/bug-a-second-schema-apply-makes-text-keys-case-sensitive`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**Seed rows are stored in the wrong columns**

```sql
declare schema main {
  table t { id integer primary key, code text, name text }
  seed t values (id, name, code) values ((1, 'Nm', 'Cd'))
};
apply schema main with seed;
select id, code, name from t;
-- today: (1, 'Nm', 'Cd')
-- expected: (1, 'Cd', 'Nm')
```

```sql
declare schema main { table t { id integer primary key, name text } };
apply schema main;
declare schema main { table t { id integer primary key, code text null, name text } seed t ((2, 'Cd', 'Nm')) };
apply schema main with seed;
select id, code, name from t;
-- today: (2, 'Nm', 'Cd')
-- expected: (2, 'Cd', 'Nm'), as in a new database
```

**Taking `null` out of a declared column changes nothing**

```sql
declare schema main { table t { id integer primary key, note text null } };
apply schema main;
declare schema main { table t { id integer primary key, note text } };
diff schema main;
apply schema main;
insert into t (id, note) values (1, null);
-- today: the diff is empty, and NULL is accepted
-- expected: ALTER TABLE t ALTER COLUMN note SET NOT NULL, and NULL refused, as in a new database
```

**Changing what a key does on conflict is ignored**

```sql
declare schema main { table t (id integer primary key on conflict replace, v text) };
apply schema main;
insert into t values (1, 'old');
declare schema main { table t (id integer primary key, v text) };
apply schema main;
insert into t values (1, 'new');
-- today: the row is replaced
-- expected: UNIQUE constraint failed: t PK.
```

**An index that moves to another table is not moved**

```sql
declare schema main { table a { id integer primary key, email text } table b { id integer primary key, email text } unique index ix on a (email) };
apply schema main;
declare schema main { table a { id integer primary key, email text } table b { id integer primary key, email text } unique index ix on b (email) };
apply schema main options (allow_destructive = true);
select name, tbl_name from schema() where type = 'index';
insert into b values (1, 'x'), (2, 'x');
-- today: ix is still on a, and the insert is accepted
-- expected: ix is on b, and the insert is refused
```
