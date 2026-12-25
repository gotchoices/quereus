---
description: A materialized view can hold wrong counts, or rows that a rollback took back, and does not say that it is out of date. A query on the committed state can show uncommitted rows through one. A maintained table with a unique column is read whole for each changed row.
architecture: docs/mv-maintenance.md
difficulty: hard
repro: each row below was shown by a run on v6.3.0; v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A materialized view miscounts, or keeps rows that never were

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| A query on `committed.<table>` that a materialized view can answer shows the open transaction's rows. An assertion that compares the old state with the new lets a forbidden change through. | Rules over `committed`, with a materialized view on the same table. | small |
| A view that groups by a duration or a JSON column miscounts or loses a group when equal values are spelled differently. | `PT1H` beside `PT60M`; the same JSON object with its keys in another order. | medium |
| A view with a count and `min` or `max` counts a row twice when one statement moves a parent into the group of its child and a foreign-key action then changes that child. | Grouped views over trees. | medium |
| A view created inside a transaction keeps the transaction's rows after a rollback. | Creating a view after writes in the same transaction. | medium |
| On an isolated persistent store, `alter table … add column` on any table inside a transaction makes the pending rows of views permanent. After a rollback the view has rows that its table does not have, also after a reopen. | A schema change in a transaction that also writes. | medium |
| A maintained table with a unique column is read whole for each row that changes. | Persistent stores: 50 changed rows in a table of 1,000 read 50,000 entries, 93 ms instead of 12. | small |

`refresh materialized view` repairs the wrong rows. Until then the view is not marked as out of date.

# Reproduction

**The committed state shows uncommitted rows**

```sql
create table tasks (id integer primary key, title text, status text);
insert into tasks values (1, 'one', 'open'), (2, 'two', 'open'), (3, 'three', 'done'), (4, 'four', 'done'), (5, 'five', 'done'), (6, 'six', 'done'), (7, 'seven', 'done'), (8, 'eight', 'done'), (9, 'nine', 'done'), (10, 'ten', 'done'), (11, 'eleven', 'done'), (12, 'twelve', 'done'), (13, 'thirteen', 'done'), (14, 'fourteen', 'done'), (15, 'fifteen', 'done'), (16, 'sixteen', 'done'), (17, 'seventeen', 'done'), (18, 'eighteen', 'done'), (19, 'nineteen', 'done'), (20, 'twenty', 'done');
create materialized view open_tasks as select id, title, status from tasks where status = 'open';
begin;
insert into tasks values (99, 'uncommitted', 'open');
select id from committed.tasks where status = 'open';
-- today: 1, 2, 99
-- expected: 1, 2
```

**Equal values that are spelled differently**

```sql
create table t (id integer primary key, d timespan, n integer, r real);
create materialized view mv as select d, count(*) as c from t group by d;
insert into t values (1, 'PT1H', 1, 1.5), (2, 'PT60M', 1, 1.5);
select c from mv;
-- today: 1
-- expected: 2
```

**A parent that moves into the group of its child**

```sql
pragma foreign_keys = true;
create table folder (id integer primary key, parent_id integer null, kind text, size integer, foreign key (parent_id) references folder(id) on delete cascade);
insert into folder values (1, null, 'B', 5), (2, 1, 'A', 7);
create materialized view mv as select kind, count(*) as c, max(size) as m from folder group by kind;
insert or replace into folder values (1, null, 'A', 10);
select * from folder;
select * from mv;
-- today: the table holds one row, and the view gives ('A', 2, 10)
-- expected: ('A', 1, 10)
```

**A view created inside a transaction**

```sql
create table src (id integer primary key, v integer);
insert into src values (1, 1), (3, 3);
begin;
insert into src values (2, 2);
update src set v = 99 where id = 1;
delete from src where id = 3;
create materialized view mv as select id, v from src;
rollback;
select id, v from src;
select id, v from mv;
-- today: src is (1, 1), (3, 3) and mv is (1, 99), (2, 2)
-- expected: both are (1, 1), (3, 3), or the view is gone or marked as out of date
```

**`alter table` in a transaction on an isolated store**

`store` is `createIsolatedStoreModule({ provider })` of `@quereus/store`.

```sql
create table src (id integer primary key, v text) using store;
create table other (id integer primary key) using store;
create materialized view mv using store as select id, v from src;
insert into src values (1, 'kept');
begin;
insert into src values (2, 'in txn');
alter table other add column c text null;
rollback;
select id from src;
select id from mv;
-- today: src is 1 and mv is 1, 2; the same after the store is closed and opened again
-- expected: both are 1
-- `pragma ddl_transaction_policy = 'strict'` refuses the alter and so avoids it
```

**A maintained table with a unique column**

```js
import { StoreModule } from '@quereus/store';
import { createCountingProvider } from '@quereus/store/testing';
const counted = new Map();
db.registerModule('store', new StoreModule(createCountingProvider(counted, 'all')));
await db.exec('create table src (id integer primary key, tag text) using store');
await db.exec('insert into src values ' + Array.from({ length: 1000 }, (_, i) => `(${i + 1}, 't${i + 1}')`).join(','));
await db.exec('create table mt (id integer primary key, tag text unique) using store maintained as select id, tag from src');
for (const s of counted.values()) s.reset();
await db.exec("update src set tag = 'x' || id where id <= 1");
console.log(counted.get('main.mt').iterateEntryCount);
// today: 1000
// expected: 0 or 1, as without `unique` or for an ordinary table with it
```

**Where to look** (lines of v6.4.0):

- Committed state: the match compares table names and not `readCommitted`, in packages/quereus/src/planner/analysis/query-rewrite-matcher.ts l.328. Not using the view for such a table is enough.
- Spelling: `canonKeyValues` compares the stored text and not the value of the type, in packages/quereus/src/core/database-materialized-views-analysis.ts l.148.
- Counted twice: the nested statement recomputes the group from rows that already include the outer change, in packages/quereus/src/core/database-materialized-views-apply.ts l.1004.
- Created in a transaction: the first rows are stored as committed, with nothing to undo them, in packages/quereus/src/runtime/emit/materialized-view-helpers.ts l.702.
- `alter table`: the commit of the change writes the view's rows and not the table's, in packages/quereus-store/src/common/store-module-base.ts l.372 and backing-host.ts l.360.
- Read whole: `enforceSecondaryUniqueForMaintenance` does not try the index, in packages/quereus-store/src/common/store-table-constraints.ts l.677.

**Beside it:** `backlog/bug-queries-answered-from-a-materialized-view-lose-rows-or-stay-old`, `backlog/bug-materialized-view-merges-nonfinite-and-null-groups` (the same key function as the second row), `backlog/bug-store-committed-ref-sees-uncommitted-rows`, `backlog/feat-transactional-ddl-native-backends`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
