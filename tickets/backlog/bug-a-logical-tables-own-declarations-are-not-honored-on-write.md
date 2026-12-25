---
description: A lens (a logical table over stored ones) can declare defaults, collations, checks and foreign keys of its own. Several of them are skipped or checked against the wrong value, and `o.*, c.*` in a lens uses only the last star.
architecture: docs/lens-constraints.md, docs/lens-default-mapper.md
difficulty: hard
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What a logical table declares for its columns is not honored

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| An upsert through a lens skips the checks and foreign keys that only the logical table has. | Lenses with rules of their own. | small |
| A default on a logical column is not used, and NULL is stored in a column declared `not null`. | Lenses with a default on a logical column. | medium |
| A collation declared on a logical column is ignored, so near-duplicates are accepted. | A case-insensitive logical key. | medium |
| A foreign key on a logical table is checked against the wrong value when its column is computed. | A computed key column. | medium |
| Clearing an optional logical column with a bound NULL fails. | A logical table split over several stored tables. | medium |
| A lens that selects `o.*, c.*` uses only the last star, so a shared column name reads from the wrong table. | A hand-written lens over a join. | small |

**Where to look:** packages/quereus/src/schema (lens compiler and prover), packages/quereus/src/planner/mutation (decomposition). This names the area; the cause was not traced here.

**Beside it:** `implement/bug-a-lens-rule-that-no-write-can-check-is-accepted-and-ignored`, `backlog/bug-lens-child-side-fk-across-members-unenforced`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**An upsert through a lens skips checks and foreign keys that only the logical table has**

```sql
declare schema y { table t (id integer primary key, qty integer) };
apply schema y;
declare logical schema x { table t (id integer primary key, qty integer, check (qty >= 0)) };
declare lens for x over y { };
apply schema x;
insert into x.t (id, qty) values (1, 3);
insert into x.t (id, qty) values (1, 5) on conflict (id) do update set qty = qty - excluded.qty;
select qty from x.t;
-- today: -2
-- expected: CHECK error, as for `update x.t set qty = -2 where id = 1`
```

**A default on a logical column is not used**

```sql
declare schema base { table t (id integer primary key, status text null) };
apply schema base;
declare logical schema app { table t (id integer primary key, status text not null default 'open') };
declare lens for app over base { };
apply schema app;
insert into app.t (id) values (1);
select status from app.t;
-- today: NULL
-- expected: 'open'
```

**A collation declared on a logical column is ignored**

```sql
declare schema y { table u (id integer primary key, email text not null unique) };
apply schema y;
declare logical schema x { table u (id integer primary key, email text collate nocase not null, unique (email)) };
apply schema x;
insert into x.u (id, email) values (1, 'Ann@x.com');
select id from x.u where email = 'ANN@X.COM';
insert into x.u (id, email) values (2, 'ann@x.com');
-- today: the select finds nothing, and the second insert is accepted
-- expected: the select finds 1, and the second insert is refused
```

**A foreign key whose column is computed is checked against the wrong value**

```sql
pragma foreign_keys = true;
declare schema y { table p (id integer primary key); table c (id integer primary key, ref integer null) };
apply schema y;
declare logical schema x { table p (id integer primary key); table c (id integer primary key, pid integer null, constraint fk foreign key (pid) references p(id)) };
declare lens for x over y { view p as select id from y.p; view c as select id, ref + 10 as pid with inverse (ref = new.pid - 10) from y.c };
apply schema x;
insert into x.c values (1, 999);
-- today: accepted, although there is no parent 999
-- expected: foreign key error, or a refusal of the schema
```

**Clearing an optional logical column with a bound NULL**

This needs a storage module that advertises one logical table split over two stored ones.

```js
import { Database, MemoryTableModule } from '@quereus/quereus';
const col = (l, b) => ({ logicalColumn: l, basisExpr: { type: 'column', name: b } });
const ad = {
	id: 'T_core', logicalTable: 'T', role: 'primary-storage',
	storage: {
		anchorRelationId: 'T_core',
		members: [
			{ relationId: 'T_core', relation: { schema: 'main', table: 'T_core' }, presence: 'mandatory', columns: [col('id', 'id'), col('a', 'a')] },
			{ relationId: 'T_c', relation: { schema: 'main', table: 'T_c' }, presence: 'optional', columns: [col('c', 'c')] },
		],
		sharedKey: { kind: 'logical-tuple', keyColumnsByRelation: new Map([['T_core', ['id']], ['T_c', ['id']]]) },
	},
};
class AdModule extends MemoryTableModule { getMappingAdvertisements() { return [ad]; } }
const db = new Database();
db.registerModule('admod', new AdModule());
await db.exec('create table T_core (id integer primary key, a integer null) using admod');
await db.exec('create table T_c (id integer primary key, c integer) using admod');
await db.exec('declare logical schema x { table T { id integer primary key, a integer null, c integer null } }');
await db.exec('apply schema x');
await db.exec('insert into main.T_core values (1, null), (2, null)');
await db.exec('insert into main.T_c values (1, 1000)');
await db.exec('update x.T set c = ? where id = ?', [null, 1]);
// today: NOT NULL constraint failed: T_c.c
// expected: the row of T_c is removed, as with `update x.T set c = null where id = 1`
```

**A lens that selects `o.*, c.*` uses only the last star**

```sql
declare schema y { table Orders { id integer primary key, customer_id integer } table Customers { id integer primary key, cname text } };
apply schema y;
insert into y.Customers values (1, 'Ada');
insert into y.Orders values (10, 1);
declare logical schema x { table Orders { id integer primary key, customer_id integer, cname text } };
declare lens for x over y { view Orders as select o.*, c.* from y.Orders o join y.Customers c on c.id = o.customer_id };
apply schema x;
select id from x.Orders;
-- today: 1 (the id of the customer)
-- expected: 10
```
