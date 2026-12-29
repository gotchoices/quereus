---
description: If a transaction changes a table, renames it, and is then rolled back, the isolation layer still believes the table has uncommitted changes, so a later change of its primary key is wrongly refused.
architecture: docs/design-isolation-layer.md
files:
  - packages/quereus-isolation/src/isolated-table.ts     # `clearOverlay`, called by the registered connection's rollback, uses the name the table object was built with
  - packages/quereus-isolation/src/isolation-module.ts   # `adoptRename` moves the overlay to the new name; `clearConnectionOverlay`
  - packages/quereus-isolation/test/isolation-layer.spec.ts
difficulty: medium
repro: verified
severity: edge-case
likelihood: unusual
tradeoffs: It takes a rename in the same transaction as a write, with nothing run between the rename and the rollback, and it clears itself at the next commit that writes an isolated table, so a maintainer may reasonably leave it.
----
# A rollback after a rename leaves the table's uncommitted state behind

The isolation layer keeps a transaction's uncommitted rows for one table in a staging table called an overlay, filed under the table's current name. A rename moves the overlay to the new name. The connection that receives the rollback was registered before the rename and still looks under the old name, so it finds nothing to discard.

If any statement uses the table under its new name before the rollback, a second connection is registered under that name and its rollback discards the overlay. The fault needs the rollback to follow the rename directly.

# Reproduction

Run on the current source, 2026-12-29, with `IsolationModule` over `MemoryTableModule` registered as `isolated`:

```sql
create table t (id integer primary key, v integer) using isolated;
insert into t values (1, 0);
begin;
update t set v = 7;
alter table t rename to t2;
rollback;
alter table t2 alter primary key (v);
-- today: Cannot alter the primary key of 'main.t2' while this transaction has uncommitted changes staged for it; commit or roll back first.
-- expected: the primary key changes
```

After the `rollback`, `IsolationModule.connectionOverlays` still holds `main.t2` marked as having changes, and `db.getAllConnections()` still lists `main._overlay_t_2`. The rows read from `t2` are the committed ones, so no wrong rows were seen.

It does not grow: the next commit that writes an isolated table discards every overlay of that `Database`, and so did an `alter table … add column` in the same run.

The rename itself is not undone by the rollback; that is existing behaviour and not part of this ticket.

# Expected

A rollback discards the overlay of every table the transaction wrote, under whatever name the table has by then, and removes the overlay's connection.

# Constraint

`adoptRename` deliberately leaves `preOverlaySavepoints` (the savepoints older than the overlay) under the old name, for the reasons given in its comment and in the design document's section on table lifecycle. A fix has to keep that behaviour.
