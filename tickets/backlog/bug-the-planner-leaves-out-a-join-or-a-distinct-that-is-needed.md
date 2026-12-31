---
description: The planner leaves out a step it takes for unnecessary. A join to a table of the same name in another schema, or between a table and the last committed state of its parent, is skipped as if a match were certain, and `distinct` is skipped over a recursion or a partial unique index although equal values remain.
architecture: docs/optimizer-rules.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0; v6.4.0 has the same code by reading; the `committed.` row was shown by a run on 2026-12-31
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# The planner leaves out a join or a `distinct` that is needed

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| A join, `exists` or `not exists` against a table that has the name of the parent table but is in another schema is not run. All rows count as found. | Comparing two schemas with the same tables, such as a draft with the published state. | small |
| A join, `exists` or `not exists` between a table and its parent is not run when one of the two is read through `committed.` and the other is not. All rows count as found. | An assertion or check that compares the old state with the new, inside a transaction that changes both tables. It can pass when it should fail. | small |
| A recursion with `union` keeps values that are equal in the column's collation or type, and `select distinct` over it does not remove them. | A tree or graph whose keys ignore case. | small |
| `select distinct` returns values that are equal in the column's collation, when a partial unique index with a stricter collation covers the column. | A `nocase` column with a `binary` partial unique index. | small |

# Reproduction

**A table of the same name in another schema**

```sql
declare schema s1 {
  table items (id integer primary key);
  table orders (id integer primary key, item_id integer not null, foreign key (item_id) references items(id));
}
apply schema s1;
declare schema s2 { table items (id integer primary key); }
apply schema s2;
insert into s1.items values (1), (2);
insert into s1.orders values (1, 1), (2, 2);
insert into s2.items values (1);
select o.id from s1.orders o join s2.items i on i.id = o.item_id order by o.id;
select o.id from s1.orders o where not exists (select 1 from s2.items i where i.id = o.item_id) order by o.id;
-- today: 1, 2; then no rows
-- expected: 1; then 2
```

**One side read through `committed.`** (memory backend, default options)

```sql
create table p (id integer primary key);
create table t (id integer primary key, pid integer not null references p(id));
insert into p values (1), (2);
insert into t values (1, 1), (2, 2);

begin;
insert into p values (3);
insert into t values (3, 3);
select t.id from t join committed.p on t.pid = p.id;                                  -- today 1, 2, 3; expected 1, 2
select id from t where exists (select 1 from committed.p where p.id = t.pid);         -- today 1, 2, 3; expected 1, 2
select id from t where not exists (select 1 from committed.p where p.id = t.pid);     -- today no rows; expected 3
rollback;

begin;
delete from t where id = 2;
delete from p where id = 2;
select t.id from committed.t join p on t.pid = p.id;                                  -- today 1, 2; expected 1
select id from committed.t where exists (select 1 from p where p.id = t.pid);         -- today 1, 2; expected 1
select id from committed.t where not exists (select 1 from p where p.id = t.pid);     -- today no rows; expected 2
rollback;
```

**A recursion with `union`**

```sql
create table e (a text collate nocase, b text collate nocase, primary key (a, b));
insert into e values ('a', 'B'), ('b', 'A');
with recursive r(n) as (select a from e where a = 'a' union select e.b from e join r on e.a = r.n)
select distinct n from r;
-- today: a, B, A
-- expected: a, B
```

**A partial unique index with a stricter collation**

```sql
create table t (id integer primary key, name text collate nocase not null, active integer not null);
create unique index u on t (name collate binary) where active = 1;
insert into t values (1, 'Bob', 1), (2, 'bob', 1);
select distinct name, active from t where active = 1;
-- today: two rows
-- expected: one row, as with the same index without `where`
```

**Where to look** (lines of v6.4.0):

- Other schema: `lookupCoveringFK` compares the name of the parent table and not its schema, in packages/quereus/src/planner/util/ind-utils.ts l.108; `checkFkPkAlignment` likewise, in key-utils.ts l.648. `seedTableForeignKeyInds` in the first file does it right.
- One side `committed.`: the same function gets two `TableSchema` objects, and `committed.t` has the same one as `t`, so it cannot tell them apart. `TableColumnMapping` in the same file, which its callers in the join and subquery rules already hold, could carry `readCommitted` from the table reference. A foreign key says nothing when the two sides differ in it. The inclusion dependencies that `seedTableForeignKeyInds` attaches to a table reference have the same gap by reading: their target names a table, not which state of it. A left join that is left out is still right, because that rests on the parent's key being unique. `committed-reads-are-not-answered-from-a-materialized-view` fixed the same mistake in the materialized-view matcher; the review of that ticket found this one.
- Recursion: duplicates are found with the plain row comparison, in packages/quereus/src/runtime/emit/recursive-cte.ts l.50. A plain `union` uses the one that knows types and collations.
- Partial index: `extractPartialUniqueGuardedFds` lacks the collation check that a full index gets, in packages/quereus/src/planner/analysis/partial-unique-extraction.ts l.104.

**Beside it:** `backlog/bug-the-planner-trusts-a-key-order-or-reference-that-does-not-hold`, `implement/bug-a-second-equality-in-a-join-to-a-parent-table-is-ignored`, `backlog/bug-names-in-another-schema-or-with-a-colon-reach-the-wrong-table`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
