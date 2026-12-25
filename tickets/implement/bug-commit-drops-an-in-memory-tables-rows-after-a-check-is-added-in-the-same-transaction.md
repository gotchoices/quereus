---
description: In one transaction, write to an in-memory table, add a CHECK or a foreign key to it, then write to any other table and commit. The commit reports success and the first table's rows are gone.
architecture: docs/memory-table.md
files:
  - packages/quereus/src/vtab/memory/layer/manager.ts   # `addConstraint` 3154-3188 with `addCheckConstraint` 3201 and `addForeignKeyConstraint` 3319; `adoptSchemaOnOpenLayers` 3886; `commitTransaction` 572-627 (the log-only refusals at 592, 609, 616-620)
  - packages/quereus/test/logic/41.8-alter-savepoint-staged-rows.sqllogic
  - packages/quereus/test/ddl-in-transaction-validation.spec.ts
  - docs/memory-table.md
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: data-loss
likelihood: unusual
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table orders (id integer primary key);
create table tasks (id integer primary key);
begin;
insert into orders values (1);
alter table orders add constraint ck check (id > 0);
insert into tasks values (1);
commit;                     -- succeeds
select id from orders;      -- no rows; expected 1
```

The same loss was seen with `add constraint … foreign key`, with `add column … check (…)`, and with a `savepoint` in place of the write to `tasks`. With `commit` directly after the `alter`, that commit keeps its rows and the next transaction that writes `orders` and then `tasks` loses its `orders` row. `add column … references` and `rollback to savepoint` take the same path by reading.

# Why

Each open transaction layer of a memory table holds the `TableSchema` object it was made with. A savepoint freezes the pending layer into a snapshot, and every writing statement takes one on every open connection, so the write to `tasks` freezes the layer of `orders`.

At commit, `MemoryTableManager.commitTransaction` publishes a snapshot only when its schema is the same object as the manager's. Otherwise it writes a line to the log, drops the snapshot and returns normally.

An `alter` must therefore hand its new schema to the open layers with `adoptSchemaOnOpenLayers`. Inside `addConstraint`, only the UNIQUE arm does (3266, 3308). The CHECK arm and the foreign key arm do not.

# Expected

The rows are there after the commit, and the constraint holds for them. If the commit ever has to refuse a snapshot that holds the connection's own uncommitted work, it fails instead of reporting success.

# Direction

1. `addConstraint` calls `adoptSchemaOnOpenLayers(this.tableSchema)` once, after whichever arm ran, and the two calls inside the UNIQUE arm go. A new kind of constraint then cannot miss it. Adopting a CHECK or a foreign key rebuilds no index, because the `IndexSchema` objects are unchanged.
2. `commitTransaction` throws `INTERNAL` where it drops a snapshot today, when that snapshot holds uncommitted work (`hasOpenWork()`). A connection that only reads a former head has none and raises nothing.

Every other arm that installs a schema on this module was read (add, drop and rename column, alter column, alter primary key, create and drop index, drop and rename constraint, rename table): each adopts or rebuilds the layers. If the new error makes an existing test fail, that test was hiding a lost write: correct the arm it points at, not the error.

The new error does not cover the third form of the reproduction, a pending layer committed directly on an old schema object (650-654): there it shows at the next transaction, as an error instead of a silent loss. Testing the schema object in that branch as well is worth it when it costs one comparison.

Nothing stored or sent changes. `BUILTIN_SEMANTICS_EDITION` stays.

# Edge cases

- `add column` with an inline constraint reshapes the layers first and then adopts once for each constraint.
- A refused foreign key throws before anything is changed, so no layer is touched.
- The constraint survives `rollback to savepoint`, as other schema changes on this module do.
- Connections commit one after another, so when the new error is raised, tables that committed earlier in the same `commit` stay committed. State it in `docs/memory-table.md`.

# Tests

- `41.8-alter-savepoint-staged-rows.sqllogic`, which also runs on the store: a CHECK with `rollback to`, with a savepoint only, with a write to another table, and with a second transaction after the commit; a foreign key; `add column` with an inline CHECK and with an inline reference. Each reads the rows back after the commit.
- `ddl-in-transaction-validation.spec.ts`: a snapshot left on an old schema object makes the commit fail.
