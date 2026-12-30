---
description: The planner takes an assertion as always true, so rows that break one cannot be found or repaired. Assertions over groups let violations through, and the first commit after an assertion is created can skip it. Each commit also plans every assertion again.
architecture: docs/optimizer-assertions.md, docs/sql-constraints.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Assertions are trusted as facts, skipped, or checked wrongly

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| The planner treats assertions as always true. Rows that break one cannot be found or repaired inside the transaction, repeated queries stay wrong after the assertion is dropped, and a table of the same name in another schema loses rows. | Everyone who uses assertions. Not using them as facts for planning fixes all three. | small |
| An assertion that counts groups lets violations through and refuses valid work. | An assertion over a grouped subquery. | medium |
| The first commit after an assertion is created can skip it. | An assertion that groups by a unique column which is not the key. | small |
| Each commit plans every assertion over a whole table again: 7 ms a commit with five. | Several assertions. | small |
| An assertion that names a collation nobody registered is accepted, and then every write to the table it reads fails until it is dropped. | An assertion with a misspelled collation. | small |

**Where to look:** packages/quereus/src/runtime (deferred constraints and assertions), packages/quereus/src/planner (facts taken from assertions). This names the area; the cause was not traced here.

**Beside it:** `backlog/bug-assertion-created-over-violating-rows-is-used-as-fact`, `implement/bug-an-assertion-is-gone-after-a-reopen`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**Assertions are treated as always true: inside the transaction**

```sql
create table t (id integer primary key, x integer not null);
create assertion pos check (not exists (select 1 from t where x < 0));
begin;
insert into t values (1, -5);
select count(*) from t where x < 0;
delete from t where x < 0;
commit;
-- today: the count is 0, the delete removes nothing, and the commit fails
-- expected: the count is 1, the delete removes the row, and the commit succeeds
```

**Assertions are treated as always true: after the assertion is dropped**

```js
await db.exec('create table t (id integer primary key, a real)');
await db.exec('create assertion nn check (not exists (select 1 from t where a < 0))');
const stmt = db.prepare('select id, a from t where a < 0');
for await (const r of stmt.iterateRows()) { /* run it once */ }
await db.exec('drop assertion nn');
await db.exec('insert into t values (1, -1)');
for await (const r of stmt.iterateRows()) console.log(r);
// today: no row (a newly prepared copy gives the row)
// expected: [1, -1]
```

**Assertions are treated as always true: a table of the same name in another schema**

```sql
create table main.t (id integer primary key, x integer);
create table temp.t (id integer primary key, x integer);
create assertion a check (not exists (select 1 from t where x < 0 with schema "temp"));
insert into main.t values (1, -5);
select * from main.t where x < 0;
-- today: no rows
-- expected: (1, -5)
```

**An assertion that counts groups**

```sql
create table t (id integer primary key, x integer);
insert into t values (1, 10), (2, 10), (3, 10), (4, 10), (5, 10), (6, 10), (7, 10), (8, 10), (9, 10), (10, 10);
create assertion a check ((select count(*) from (select id from t group by id)) <= 10);
insert into t values (11, 10);
-- today: accepted
-- expected: refused
-- with `>= 10` in place of `<= 10`, today: refused; expected: accepted
```

**The first commit after an assertion is created can skip it**

```js
await db.exec('create table acct (id integer primary key, code text not null unique, bal integer not null)');
await db.exec('insert into acct values ' + Array.from({ length: 50 }, (_, i) => `(${i + 100}, 'c${i}', 10)`).join(','));
await db.exec(`create assertion no_overdraft check (not exists (
	select 1 from (select code, sum(bal) as s from acct group by code) where s < 0))`);
await db.exec('update acct set bal = -5 where id = 107');
// today: stored without an error; later updates of this kind are refused
// expected: Integrity assertion failed
```

**Each commit plans every assertion over a whole table again**

```js
await db.exec('create table stock (id integer primary key, qty integer not null)');
await db.exec('insert into stock values ' + Array.from({ length: 200 }, (_, i) => `(${i}, 10)`).join(','));
for (const i of [0, 1, 2, 3, 4]) await db.exec(`create assertion a${i} check ((select sum(qty) from stock) >= ${-i})`);
const stmt = db.prepare('update stock set qty = ? where id = ?');
for (let i = 0; i < 400; i++) await stmt.run([11, i % 200]);
// today: 6.98 ms per update; 1.76 ms with one assertion and 0.12 ms with none; the query of each assertion is planned at each commit
// expected: planned once
```

**A collation nobody registered** (run on 2026-12-29, on the tree after `bug-an-assertion-is-gone-after-a-reopen`)

```sql
create table s (id integer primary key, n text);
create assertion col check (not exists (select 1 from s where n = 'a' collate rev));
insert into s values (1, 'b');
-- today: the assertion is created; the insert fails with "no such collation sequence: REV"
-- expected: "create assertion" fails
```

`buildCreateAssertionStmt` only builds the plan, and a collation is looked up when the plan is emitted. `compileImportedAssertion` in `packages/quereus/src/schema/manager.ts` emits it for that reason, so the same assertion in a saved catalog is reported at the reopen.
