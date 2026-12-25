---
description: One statement or one transaction that writes more than about 120,000 rows fails with "Maximum call stack size exceeded" when the table has a foreign key or someone listens to changes. In one case the failed statement also makes the database forget a check it still owed, and a row that breaks a foreign key is stored.
architecture: docs/runtime.md
files:
  - packages/quereus/src/runtime/deferred-constraint-queue.ts   # `rekeyBucket` (377), `cloneAll` (491), `merge` (519)
  - packages/quereus/src/core/database-events.ts   # `flushBatch` (992, 997, 1002), `releaseSavepointLayer` (1322, 1329, 1337)
  - packages/quereus/src/core/database-transaction.ts   # `releaseSavepoint` (1060), `releaseSavepointLayer` (1126-1147)
  - packages/quereus/src/core/database-materialized-views-apply.ts   # 618, 876, 1051
  - packages/quereus/test/stress.spec.ts
repro: run on v6.3.0, Node 22: 125,000 rows pass, 127,000 fail. The source of v6.4.0 has the same lines. The limit depends on the size of the stack; it was not measured in a browser.
severity: corruption
likelihood: unusual
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

- `insert … select` of about 126,000 rows or more fails with `RangeError: Maximum call stack size exceeded` and is rolled back. The table has a foreign key, or the database has a data or commit listener.
- Many smaller inserts into a table with a foreign key, in one transaction, all succeed. Then `commit` fails in the same way, and again at every new try.
- `begin; savepoint s;`, then a row that breaks a foreign key, then an insert that overflows. The large insert fails. `release s; commit;` succeeds, and the bad row is stored.
- With a listener and a savepoint still open, `commit` can report a failure although the rows are stored: the events are collected after the commit has succeeded. Found by reading.

# Why

Arrays with one element for each written row are appended with `target.push(...source)`. The spread puts every element on the call stack.

The stored bad row has a second cause. `TransactionManager.releaseSavepointLayer` takes its layer of the change log away first and can then throw. The error path rolls back to the savepoint of the statement, which takes away one layer of each kind. The layer of the statement was already gone, so the rollback takes the one of the enclosing savepoint. At commit the row is missing from the change log, and the check it owed is dropped as "row no longer exists".

# Expected

The number of rows a statement or a transaction writes is limited by memory and not by the call stack. A failed statement leaves every check of the enclosing savepoint in place.

# Direction

- A helper `appendAll(target, source)` in `packages/quereus/src/util/append-all.ts`, a plain loop. It replaces the spread at each of the lines listed above.
- `releaseSavepointLayer` merges the change log before it takes any layer away. The steps after the first removal are plain appends.
- `releaseSavepoint` removes each savepoint name together with its layer, so that names and layers still match when a release of several savepoints stops on the way.

# Edge cases

- The order stays the same: first the entries of the parent, then those of the released layer.
- When the merge of the change log throws, records already merged stay in the parent's layer. The parent's checks and its layer survive.
- `commit` with an open savepoint collects the open layers in `cloneAll` and `flushBatch`. Both are covered.

# Not part of this ticket

- `insert … values` with a very long list of literals. The scheduler passes each value as an argument of a call, and some walks over the plan spread `getChildren()`. That limit is on the length of the SQL text and needs its own change.
- `bytesToBase64` in `packages/quereus-sync/src/sync/wire.ts` spreads the bytes of one value. A note there records it.

# Formats

Nothing stored changes, and no query result does. `BUILTIN_SEMANTICS_EDITION` does not rise. A row that was stored without its check stays. A query for child rows without a parent finds it.

# Tests

- `test/stress.spec.ts`, 150,000 rows: one insert with a foreign key; the same in statements of 10,000 rows in one transaction; a bad row before a large insert in one savepoint, where `commit` has to fail; listeners without a foreign key, with and without an open savepoint; a delete that empties a materialized join. The first three fail today.
- `test/runtime/deferred-constraint-queue.spec.ts`: release, evaluation from an open layer, and a rename onto a name that already has checks. Each counts the checks that ran, so that a lost check fails too.
- `test/incremental/transaction-merge.spec.ts`: a release that is made to throw does not lose the checks of the enclosing savepoint. Look at the result and not at the number of merges, which depends on the implementation.

# Not verified

- The time and memory of the 150,000-row cases in the ordinary test run. If one takes more than a few seconds, move it to the slow set.
- The case with the listener and the open savepoint, which was only read.

# Reproduction

Each block starts from a new database with these tables.

```sql
create table parent (id integer primary key);
insert into parent values (1);
create table child (id integer primary key, pid integer not null, foreign key (pid) references parent(id));
```

**One large insert**

```sql
insert into child select value, 1 from generate_series(1, 200000);
select count(*) from child;
-- today: RangeError: Maximum call stack size exceeded, and 0 rows
-- expected: 200000
```

**Smaller inserts in one transaction**

```js
await db.exec('begin');
for (let i = 0; i < 200000; i += 10000) {
	await db.exec(`insert into child select value, 1 from generate_series(${i + 1}, ${i + 10000})`);
}
await db.exec('commit');
// today: every insert succeeds, and `commit` fails with the RangeError
// expected: committed
```

**A listener and no foreign key**

```js
await db.exec('create table plain (id integer primary key, pid integer not null)');
db.onDataChange(() => {});
await db.exec('insert into plain select value, 1 from generate_series(1, 200000)');
// today: the RangeError; without the listener the insert succeeds
// expected: 200000 rows
```

**A row that breaks the foreign key is stored**

```sql
begin;
savepoint s1;
insert into child values (-1, 999);
insert into child select value, 1 from generate_series(1, 200000);  -- fails with the RangeError
release s1;
commit;
select * from child;
-- today: the commit succeeds, and (-1, 999) is stored
-- expected: the commit is refused, as it is when the large insert has only 1,000 rows
```
