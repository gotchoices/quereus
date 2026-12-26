---
description: When an application replaces a storage module by registering a new one under the same name, ordinary reads and writes go to the new module, but materialized views and ALTER TABLE keep using the old one. If the old one is closed, a write commits its own table's rows and then fails on the view's, so a change reported as failed is half stored.
architecture: docs/schema.md, docs/mv-backing-host.md#cross-module-atomicity
files:
  - packages/quereus/src/core/database.ts  # Database.registerModule (~1398)
  - packages/quereus/src/schema/manager.ts  # SchemaManager.registerModule (~462): replaces the entry in `modules`; no table record is touched
  - packages/quereus/src/schema/table.ts  # requireVtabModule (~114): reads the module off the table's own record
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts  # resolveBackingHost (~3213)
  - packages/quereus/src/runtime/emit/scan.ts  # ~103: a compiled plan keeps the module it captured at emission
  - packages/quereus/src/runtime/emit/alter-table.ts  # every arm resolves its module with requireVtabModule
  - packages/quereus/src/core/database-transaction.ts  # commitOrder (~356): backing connections commit last
repro: by reading 6.3.0; not run
---

Filed from the SiteCAD board (`bug-after-a-device-reopens-its-storage-a-new-object-is-saved-in-part`).

## What goes wrong

`registerModule(name, module)` "replaces any existing module with the same name" (docs/schema.md). A host does that when it opens a store again after losing its connection to it: the tables are the same, only the module instance is new. After it, two rules for finding a table's module disagree:

- A scan or a write of an ordinary table looks the module up by name when the statement is planned, so it reaches the new instance.
- `requireVtabModule(tableSchema)` answers the instance the table was created with. Everything that uses it stays on the old one: `resolveBackingHost`, so every write to a materialized view's backing table, the view rewrite's cost gate, and every `alter table`, `create index`, `drop table` and `analyze`.
- A maintenance plan compiled before the replacement keeps the instance its scans captured, so a residual plan (a group's `min()` read again, for one) reads its source through the old one.

With the old instance closed, an insert into a source table does this: the row is staged on the new instance, the derived row on the old one; `commitOrder` commits the ordinary connection first, then the backing connection throws. The caller is told that the insert failed, the source row is stored, and the view lacks it. Every later write to a source of a materialized view does the same.

## What is expected

After `registerModule` over a name in use, every table recorded under that name is served by the new instance, whichever statement asks: reads, writes, view maintenance, DDL. Compiled statements and maintenance plans that captured the old instance are compiled again before their next use.

Refusing the replacement would not do: hosts rely on it to go on after a lost connection.

## Reproduce

A module with the backing-host capability over a store object that can be closed. Create a table and two materialized views over it, one a projection and one `group by` with `min()`. Close the store object, register a new module instance over the same data under the same name, then insert into the table. Expected: the insert resolves and both views show the row. By reading, it throws from the closed instance, and the row is in the table and in neither view. Then `alter table … add column` on the source.

## What a host can do meanwhile

Evict the schema's catalog and `apply schema` again after registering, which the filing project now does.
