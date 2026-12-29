---
description: A unique index with a `where` clause compares that clause letter for letter, although the column ignores case, so it accepts duplicates. Beside an ordinary index on the same column, it also makes a harmless column change fail.
architecture: docs/sql-constraints.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0; v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A partial unique index accepts duplicates, or refuses a column change

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| The `where` of a unique index compares letter for letter and ignores the collation or type of the column. Duplicates are accepted, and valid rows can be refused. | A partial index over a column with `collate nocase`, or over a duration. | medium |
| `alter column` is refused with a false UNIQUE error when an ordinary index covers the same column as the partial one. | In-memory tables: "unique among the rows that are not deleted", plus an index for searching. | small |

# Reproduction

**The `where` of the index compares letter for letter**

```sql
create table t (id integer primary key, x integer, status text collate nocase);
create unique index u on t (x) where status = 'active';
insert into t values (1, 7, 'active');
insert into t values (2, 7, 'Active');
select id from t where status = 'active';
-- today: the second insert is accepted, and the query finds 1 and 2
-- expected: UNIQUE error
```

```sql
create table n (id integer primary key, x integer, status text collate nocase);
create unique index un on n (x) where status <> 'deleted';
insert into n values (1, 7, 'live');
insert into n values (2, 7, 'Deleted');
-- today: refused
-- expected: accepted, as with 'deleted'
```

**The same `where` does not convert a quoted value to the column's type** (run on the tree of 2026-12-29)

```sql
create table e (id integer primary key, k integer, ts timestamp);
create unique index e_k on e (k) where ts >= '2020-01-01';
insert into e values (1, 1, '2024-06-01');
insert into e values (2, 1, '2024-07-01');
-- today: accepted. A timestamp is stored as a number, which sorts below any text, so the
--   index covers no row at all
-- expected: UNIQUE error
```

**A column change that is refused**

```sql
create table t (id integer primary key, email text, deleted integer);
create unique index u on t (email) where deleted = 0;
create index ix on t (email);
insert into t values (1, 'a@x', 1), (2, 'a@x', 1);
alter table t alter column email set collate nocase;
-- today: UNIQUE constraint failed: t (email)
-- expected: accepted, as it is without ix
```

**Where to look** (lines of v6.4.0):

- `compilePredicate` compares every value with the plain comparison, in packages/quereus/src/vtab/memory/utils/predicate.ts l.168. The persistent store and the isolation layer use it too (packages/quereus-store/src/common/store-table-constraints.ts l.194, packages/quereus-isolation/src/isolated-table.ts l.1810). An index that exists already has to be built again after the fix, with a check for duplicates. In `@quereus/store` nothing does that yet: a raised `BUILTIN_SEMANTICS_EDITION` makes it compute views again, not the indexes of ordinary tables (docs/mv-backing-host.md, § The edition in the store's two entries).
- `compilePredicate` also compares each literal as it is written. A query and a CHECK first convert it (`crossTypeCoercion`, `comparandConverter`; `comparedValue` in packages/quereus/src/planner/analysis/check-extraction.ts wraps the two). `recognizeConjunctiveClauses` in packages/quereus/src/planner/analysis/partial-unique-extraction.ts tells the planner which rows the index covers, and it keeps the literals as written to match. Change the two together or not at all: if only one converts, the planner takes rows as unique that the index never compared.
- `indexEnforcesUnique` matches an index to a unique rule by its columns alone, in packages/quereus/src/schema/unique-enforcement.ts l.60, called from packages/quereus/src/vtab/memory/layer/manager.ts l.3695.

**Beside it:** `backlog/bug-comparisons-ignore-a-collation-type-or-empty-limit`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.
