---
description: With another schema first in `schema_path`, statements that the engine writes for itself act on that schema's table of the same name. After a table change, a repeated statement can write to the wrong column when a table or schema name holds a colon.
architecture: docs/schema.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: data-loss
likelihood: rare
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Names in another schema, or with a colon, reach the wrong table or column

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| With another schema first in the search path, statements that the engine writes for itself act on that schema's table of the same name. A column with its data can be dropped from the wrong table. | One table name in two schemas. | medium |
| After a table change, a repeated statement writes to the wrong column when the table or schema name has a colon. | Names with a colon. The key joins schema and table with one. | small |

**Where to look:** every place in packages/quereus/src that builds SQL text for its own use (qualify the table), and `key.split(':')` in packages/quereus/src/planner/planning-context.ts (l.122) and packages/quereus/src/runtime/emission-context.ts (l.84 and 301). This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.

# Reproduction

**Another schema first in the search path**

```sql
create table main.t (id integer primary key, x integer null);
create table temp.t (id integer primary key, x integer null);
insert into main.t values (1, 10);
insert into temp.t values (2, 20);
pragma schema_path = 'temp,main';
declare schema main { table t { id integer primary key } };
apply schema main;
select * from main.t;
select * from temp.t;
-- today: main.t still has x, and temp.t has lost x with its data
-- expected: main.t loses x, and temp.t is unchanged
```

```sql
pragma foreign_keys = true;
create table main.parent (id integer primary key, v integer null);
create table main.child (id integer primary key, pid integer null, foreign key (pid) references parent(id) on delete restrict);
create table temp.child (id integer primary key, pid integer null);
insert into main.parent values (1, 0);
insert into main.child values (10, 1);
pragma schema_path = 'temp,main';
delete from main.parent where id = 1;
-- today: accepted, and row 10 has no parent
-- expected: refused
```

**A colon in the name of the table or schema**

```js
await db.exec('create table "a:b" (id integer primary key, v1 text, v2 text)');
await db.exec(`insert into "a:b" values (1, 'x', 'y')`);
const stmt = db.prepare('select v1 from "a:b"');
for await (const r of stmt.iterateRows()) console.log(r);  // ['x']
await db.exec('alter table "a:b" drop column v1');
for await (const r of stmt.iterateRows()) console.log(r);
// today: ['y'], the value of v2
// expected: an error, because v1 is gone
```
