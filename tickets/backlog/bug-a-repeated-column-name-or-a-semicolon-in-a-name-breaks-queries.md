---
description: Two faults over names. A join to a view that already has two columns `id` fails, because the engine gives out the name `id:1` twice. An index whose name has a semicolon makes a filter on its column match every row, also in an update or delete.
architecture: docs/sql-select.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0; v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A repeated column name or a semicolon in a name breaks queries

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| `select *` over a view or subquery with two columns `id`, joined to a third table with an `id`, fails. In `group by` and `returning`, one value is lost without an error. | The engine itself names the second column `id:1`, so a view with `select * from a join b` is enough. | small |
| ~~`select *` over a subquery that selects the same total twice without aliases fails.~~ Fixed by `bug-a-star-on-a-view-without-an-alias-fails-or-returns-too-many-columns`. | A generated query, mostly; an alias avoids it. | not traced |
| A query whose result has two column names that differ only in letter case fails, and so does creating a view on it. | Joining two tables that spell a column `id` and `Id`, with `select *`. | small |
| When the name of an index or unique rule has a semicolon, a filter on its column is ignored: `select`, `update` and `delete` hit every row. | In-memory tables. A unique column whose own name has a semicolon does it too. | small |

# Reproduction

**Two columns `id`, joined again**

```sql
create table a (id integer primary key);
create table b (id integer primary key, a_id integer);
create table c (id integer primary key, a_id integer);
insert into a values (1);
insert into b values (20, 1);
insert into c values (300, 1);
create view ab as select * from a join b on b.a_id = a.id;
select * from ab s join c on c.a_id = s.id;
-- today: Symbol 'id:1' already exists in the same scope.
-- expected: one row, with the columns id, id:1 and id:2 for 1, 20 and 300
```

**The same total twice in a subquery** (added in the review of `bug-two-totals-with-different-question-marks-show-the-same-value`; run on 2026-12-29)

```sql
create table t (id integer primary key, a integer);
insert into t values (1, 1), (2, 2);
select * from (select sum(a), sum(a) from t);
-- before: Symbol 'sum(a)' already exists in the same scope; no longer fails
-- expected: one row, with the columns sum(a) and sum(a):1, as the subquery gives when run alone
```

`sum(a * ?)` twice failed the same way (not run again). A repeated `a + 1` in place of the total works.

**Two names that differ only in letter case** (added in the review of `bug-a-star-on-a-view-without-an-alias-fails-or-returns-too-many-columns`; run on 2026-12-30)

```sql
create table l (id integer primary key, a integer);
create table r (Id integer primary key, A integer);
insert into l values (1, 7);
insert into r values (1, 5);
select * from l join r on l.id = r.Id;   -- today: Symbol 'id' already exists in the same scope.
select a as x, a as X from l;            -- today: Symbol 'x' already exists in the same scope.
-- expected: one row each; the second name numbered (`Id:1`, `X:1`) or kept as written
```

`disambiguateColumnNames` compares names with their case, and the scopes that register its result compare without it. `isIdentityProjection` (select-modifiers.ts) already compares without case.

**A semicolon in the name of an index**

```sql
create table t (id integer primary key, x integer);
create index "by a;b" on t (x);
insert into t values (1, 50), (2, 60), (3, 40);
select id from t where x = 50;
delete from t where x = 50;
select id from t;
-- today: 1, 2, 3; then no rows
-- expected: 1; then 2, 3
```

**Where to look** (lines of v6.4.0):

- `disambiguateColumnNames` adds a number without looking whether the new name is taken, in packages/quereus/src/planner/util/output-names.ts l.13.
- The name is written unescaped into a string that is split at semicolons, and a string that cannot be read back becomes a scan of the whole table, in packages/quereus/src/vtab/idx-str.ts l.117 and packages/quereus/src/vtab/memory/layer/scan-plan.ts l.118. Failing there would be better than scanning.

**Beside it:** `backlog/bug-valid-queries-fail-with-an-internal-message-over-column-names`, `implement/bug-a-star-on-a-view-without-an-alias-fails-or-returns-too-many-columns`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.
