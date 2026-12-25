---
description: A whole number too large for a JavaScript number is a `bigint`. In a column default, inside `over (…)`, and in the message for a row that breaks an assertion, it is put through `JSON.stringify`, which throws.
architecture: docs/types.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: crash
likelihood: rare
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A whole number beyond nine quadrillion causes an internal error

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Whole numbers beyond about 9 quadrillion in a column default, inside `over (…)`, or in a row that breaks an assertion cause an internal error. A stored table with such a default cannot be opened again. | People who write such a number. | small |

**Where to look:** `JSON.stringify` of a literal or a row, in packages/quereus/src/planner/building/select-window.ts (l.309), packages/quereus/src/core/database-assertions.ts (l.571) and packages/quereus/src/emit/ast-stringify.ts (l.1524); search for others. This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**In a column default**

```sql
declare schema main { table t { id integer primary key, lim integer default 9007199254740992 } };
apply schema main;
apply schema main;
-- today, at the second apply, and at `diff schema main`: Do not know how to serialize a BigInt
-- expected: nothing to do; a tag with such a value does the same
```

**Inside `over (…)`**

```sql
create table t (k integer primary key);
insert into t values (1);
select row_number() over (order by k + 9007199254740993) as rn from t;
-- today: Planning error: Do not know how to serialize a BigInt
-- expected: 1
```

**In a row that breaks an assertion**

```sql
create table t (id integer primary key, qty integer not null);
create assertion no_neg check (not exists (select 1 from (select id, sum(qty) as s from t group by id) where s < 0));
insert into t values (9007199254740993, -1);
-- today: Do not know how to serialize a BigInt
-- expected: Integrity assertion failed: no_neg [(9007199254740993)]
```
