---
description: After a refused `create table` the name stays taken, so the corrected statement fails as well. After a rename, `schema()` lists a view without its `create view` part, so a copy made from that text loses the view.
architecture: docs/schema.md
difficulty: easy
repro: each row below was shown by a run on v6.3.0; v6.4.0 has the same code by reading
severity: edge-case
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A schema change leaves a name taken, or a view's text cut short

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| When `create table` is refused because a foreign key's collations conflict, the corrected statement fails with "already exists", and `drop table` does not find the table. | Anybody who corrects the statement and runs it again. A rollback does not help in memory. | small |
| After a table or column that a view reads is renamed, `schema()` gives only the view's select, without name, column list and tags. | Tools that save or copy a schema from that text. | small |

# Reproduction

**The name stays taken**

```sql
create table parent (k text collate binary primary key);
create table child (id integer primary key, k text collate nocase references parent(k));  -- refused, rightly
create table child (id integer primary key, k text collate binary references parent(k));
drop table child;
-- today: Memory table 'child' already exists; then Table child not found in schema main
-- expected: the second statement creates the table, and the drop removes it
```

**The text of a view after a rename**

```sql
create table t (id integer primary key, a text null);
create view v (k, label) as select id, a from t with tags (note = 'hello');
alter table t rename to t2;
select sql from schema() where name = 'v';
-- today: select id, a from t2
-- expected: the whole `create view v (k, label) as select id, a from t2 with tags (…)`
```

**Where to look** (lines of v6.4.0):

- `createTable` runs a check that can fail after the storage module has already created the table, and does not clean up, in packages/quereus/src/schema/manager.ts l.3338 to 3362.
- The rename stores only the select as the view's text, in packages/quereus/src/runtime/emit/alter-table.ts l.2733 and l.2896. packages/quereus/src/func/builtins/schema.ts l.168 could build the text with `generateViewDDL`, as it does for tables and indexes.

**Beside it:** `backlog/bug-renaming-a-column-or-table-breaks-the-views-that-use-it`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.
