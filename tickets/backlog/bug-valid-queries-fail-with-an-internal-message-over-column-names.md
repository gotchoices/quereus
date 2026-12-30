---
description: A valid query with a counting subquery that uses an outer column twice fails with an internal message. So does sorting by a random or otherwise non-repeatable result column together with a column that is not selected. A renamed subquery shows its inner column names under `select *`.
architecture: docs/sql-select.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: common
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Valid queries fail with an internal message, or show the wrong column names

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| ~~Sorting by a joined column that is not selected can fail with an internal message. Selecting the column avoids it.~~ Fixed by `bug-sorting-by-an-alias-and-an-unselected-column-fails-or-sorts-wrongly`. | Sorting by a parent's name, for example. | medium |
| ~~A query with two table functions over one table can fail with an internal message.~~ The example below gives the expected rows in a run on 2026-12-29; which change did that was not looked up. | Two `json_each` calls without aliases. | small |
| A valid counting subquery over a join can fail with an internal message. | Using the outer row's column twice inside the subquery. | small |
| Sorting by a non-deterministic output column and by a column that is not selected can fail with an internal message, when a view, subquery or joined parent table supplies that column. Selecting the column avoids it. | Sorting by `random()` under an alias, or by an application function not registered as deterministic, with a second key. | medium |
| `select *` over `(…) as s(x, y)` shows the inner column names. | Renaming columns this way. With `using` such a join fails or returns wrong rows. | small |

**Where to look:** packages/quereus/src/planner/building (select, order by, from), src/planner/nodes (attribute ids of a table function call). This names the area; the cause was not traced here.

**Beside it:** `implement/bug-a-star-on-a-view-without-an-alias-fails-or-returns-too-many-columns`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**Sorting by a joined column that is not selected**

```sql
create table category (id integer primary key, name text);
create table item (id integer primary key, name text, category_id integer not null references category(id));
insert into category values (1, 'zeta'), (2, 'alpha');
insert into item values (1, 'a', 1), (2, 'b', 2);
select i.id, i.name from item i join category c on c.id = i.category_id order by c.name, i.name;
-- v6.4.0: No row context found for column name; fixed since
-- expected: (2, 'b'), (1, 'a')
```

**Two table functions over one table**

```sql
create table t (id integer primary key, tags text, refs text);
insert into t values (1, '[10,20]', '[7]');
select t.id from t cross join lateral json_each(t.tags) cross join lateral json_tree(t.refs);
-- v6.4.0: No row context found for column tags; no longer fails
-- expected: four rows with 1, as when both functions have an alias
```

**A counting subquery over a join**

```sql
create table o (id integer primary key, k integer not null);
create table d (id integer primary key, k integer not null, cid integer not null);
create table c (id integer primary key, fk integer not null);
insert into o values (1, 10);
insert into c values (5, 10);
insert into d values (7, 10, 5);
select o.id, (select count(*) from (select d.cid from d where d.k = o.k) x join c on c.id = x.cid where c.fk = o.k) as n from o;
-- today: No row context found for column fk
-- expected: (1, 1)
```

**Sorting by a non-deterministic output column and a column that is not selected**

Added 2026-12-29 by the review of `bug-sorting-by-an-alias-and-an-unselected-column-fails-or-sorts-wrongly`, run on the working tree of that day. Before that ticket both queries failed with "Column not found: r".

```sql
create table t (id integer primary key, name text not null);
create table s (id integer primary key, tid integer not null references t(id));
create view v as select id, name, name || '!' as label from t;
insert into t values (1, 'b'), (2, 'a');
insert into s values (1, 1), (2, 2);
select random() is not null as r, name from v order by r, label;
-- today: No row context found for column label
-- expected: (true, 'a'), (true, 'b')
select random() is not null as r, s.id from s join t on t.id = s.tid order by r, t.name;
-- today: No row context found for column name
-- expected: (true, 2), (true, 1)
```

Site: `buildFinalProjections` (`packages/quereus/src/planner/building/select-modifiers.ts`). Such an item must be computed once, so the sort stays above the projection and reads the other column from the projection's live source row. `ruleProjectionPruning` and join elimination do not see that use and remove the column. Computing the item in an extra projection under the sort, and reading it in the final projection, removes the dependency; `order by 1, id` would then also compute such an item once. When it is fixed, take the caveat out of `docs/sql-select.md` § 3.5 and the `NOTE:` at `buildPreProjectionSortKeys`.

**`select *` over `(…) as s(x, y)`**

```sql
create table t (id integer primary key, name text);
insert into t values (1, 'p');
select * from (select id, name from t) as s(x, y);
select * from (values (1, 'p')) as v(a, b);
-- today: columns id, name; then column_0, column_1
-- expected: columns x, y; then a, b
```

The same cause makes `using` look for the inner names (added 2026-12-29 by the review of `bug-a-reordered-join-drops-on-conditions`, run on the working tree of that day). It fails, or it joins on the wrong column without a message:

```sql
create table t (id integer primary key, a integer);
insert into t values (1, 1), (2, 10);
select t.id from t join (select a as q from t) r(id) using (id);
-- today: USING column not found on right side of join: id
-- expected: 1, as with `on t.id = r.id`
select t.id, r.id as rid, r.z from t join (select a as id, id as q from t) r(z, id) using (id);
-- today: one row (1, 1, 1), because it compares with the inner `id`, which is `r.z` outside
-- expected: (1, 1, 1), (2, 2, 10), as with `on t.id = r.id`
```

Site: the subquery branch of `buildFrom` (`packages/quereus/src/planner/building/select.ts`) gives the listed names to the scope only. The node's attributes keep the inner names, and both the star and `buildUsingOperand` read those. A view with a column list does not have the fault: `renameViewColumns` renames the attributes themselves. A `with r(id) as (…)` does not have it either.
