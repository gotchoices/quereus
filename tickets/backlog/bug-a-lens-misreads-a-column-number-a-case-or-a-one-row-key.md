---
description: Three faults when a lens is deployed. `order by 1` means another column than the author wrote, a check that reads a computed column inside `case` is accepted and then tests the wrong value, and a table declared to hold one row is trusted to do so without a look at its rows.
architecture: docs/lens.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0; v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A lens misreads a column number, a `case` or a one-row key

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| `order by 1` or `group by 1` in a lens uses the first column of the logical table, not of the select. The sort is wrong, or the deployment fails. | A lens whose select lists the columns in another order than the table. | small |
| A check that reads a computed column only inside `case` is deployed and then tests the stored column of the same name. Rows that break it are accepted. | A rule with `case` over a mapped column. Written with `or`, it is refused, as it should be. | small |
| A logical table with `primary key ()` is trusted to have one row, although its base table has more. `distinct` and `order by` are left out, and a second row can be inserted. | A settings table over a base table with an ordinary key. | small |

# Reproduction

**A column number**

```sql
declare schema y { table B { id integer primary key, name text, created integer, region text } }
apply schema y;
insert into y.B values (1, 'a', 200, 'n'), (2, 'b', 100, 'n'), (3, 'c', 50, 's');
declare logical schema x { table T { id integer primary key, name text, created integer } }
declare lens for x over y { view T as select created, id, name from y.B order by 1 desc limit 1 }
apply schema x;
select id from x.T;
-- today: 3
-- expected: 1, as the select gives on its own, or with `order by created`
```

**A `case` in a check**

```sql
declare schema y { table T (id integer primary key, name text, level integer) }
apply schema y;
insert into y.T values (1, 'admin', 1);
declare logical schema x { table T (id integer primary key, name text, level integer, constraint r check (case when name = 'ADMIN' then level else 1 end = 1)) }
declare lens for x over y { view T as select id, upper(name) as name, level from y.T }
apply schema x;
update x.T set level = 5 where id = 1;
select * from x.T;
-- today: deployed and accepted; the row is (1, 'ADMIN', 5), which breaks the rule
-- expected: `apply schema x` is refused with lens.unrealizable-constraint, as it is for check (name <> 'ADMIN' or level = 1)
```

**A table declared to hold one row**

```sql
declare schema y { table config (id integer primary key, theme text) }
apply schema y;
insert into y.config values (1, 'dark'), (2, 'light'), (3, 'dark');
declare logical schema x { table config (theme text, primary key ()) }
apply schema x;
select distinct theme from x.config;
-- today: dark, light, dark
-- expected: dark, light, or a refusal of the schema
```

**Where to look** (lines of v6.4.0):

- `compileOverrideBody` puts the columns in the order of the logical table and leaves the numbers as they are, in packages/quereus/src/schema/lens-compiler.ts l.1515.
- `collectColumnRefNames` goes only into children that have a `type`, and the branches of a `case` have none, in packages/quereus/src/schema/lens-prover.ts l.2708.
- `classifyKeyConstraint` takes the empty key as true without a check, in packages/quereus/src/schema/lens-prover.ts l.1761. docs/lens-constraints.md l.138 says the same and has to change with it.

**Beside it:** `backlog/debt-expression-scans-stop-at-untyped-container-nodes` (the same cause as the second row), `backlog/bug-a-logical-tables-own-declarations-are-not-honored-on-write`, `implement/bug-a-lens-rule-that-no-write-can-check-is-accepted-and-ignored`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
