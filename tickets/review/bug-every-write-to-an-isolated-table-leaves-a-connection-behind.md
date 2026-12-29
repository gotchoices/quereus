---
description: Writing to a table behind the isolation module no longer leaves an unused connection in the open database, and the engine no longer calls a connection that was removed while a commit or savepoint call was going round.
architecture: docs/design-isolation-layer.md
files:
  - packages/quereus/src/core/database.ts                # `broadcastToConnections`, `isConnectionRegistered`
  - packages/quereus/src/core/database-transaction.ts    # `commitOpenConnections`, `TransactionManagerContext`
  - packages/quereus/src/core/database-internal.ts       # comment on `removeConnectionsForTable`
  - packages/quereus-isolation/src/isolation-module.ts   # `releaseOverlayTable` (comment only)
  - packages/quereus-isolation/src/isolation-types.ts    # comment only
  - packages/quereus-isolation/test/isolation-layer.spec.ts
  - packages/quereus/test/core/connection-lifecycle-check.spec.ts
  - packages/quereus/test/core/savepoint-broadcast.spec.ts
  - docs/module-authoring-transactions.md
repro: verified
difficulty: medium
---

# Half of this had already landed

The ticket was written from the v6.4.0 source. Commit `4670917ce` (2026-12-24, a triage of a slow test) had already made `IsolationModule.releaseOverlayTable` call `removeConnectionsForTable`, with tests and a design-document paragraph. So the growing list of connections, and the slowdown it caused, were already gone before this ticket ran.

That commit left the second half open and said so in a comment: a commit or savepoint loop already under way still called the removed connection once. Measured before this change, 20 autocommit updates produced 20 such `commit` calls, and each `rollback to` an older savepoint produced one `rollbackToSavepoint`. That breaks TXN-001 in `docs/invariants.md`: "A connection removed from the registry while open receives no further calls."

# What changed

- `Database.isConnectionRegistered(connection)` is the one test for "still registered". It compares the object, not only its id. It is also on `TransactionManagerContext`, and `registerConnection`'s error path now uses it.
- The commit loop (`commitOpenConnections`) asks it before each `commit`.
- The three savepoint broadcasts share one private method, `broadcastToConnections`, which asks it before each call.
- The rollback loop is unchanged. It starts every rollback in one synchronous pass, before any overlay has finished being destroyed.
- Comments and `docs/module-authoring-transactions.md` say that the rule also holds for a removal made during another connection's call. The old comment on `releaseOverlayTable` is corrected.

Skipping cannot lose a write in the tree today: the only source paths that remove a connection are a dropped table, the store's rename, and a released overlay. The first two run as statements, not inside a commit. `unregisterConnection` has no caller in any `src`.

# Tests

| Test | What it verifies |
|---|---|
| `connection-lifecycle-check.spec.ts`: "a connection removed during another connection's commit gets neither a commit nor a rollback" | The commit loop skips it, and the rollback after a later failed commit does too. Failed before the change. |
| `savepoint-broadcast.spec.ts`: "a connection removed while a rollback-to is being broadcast is skipped" | The shared broadcast skips it. Failed before the change. |
| `isolation-layer.spec.ts`, "a discarded overlay leaves no registered connection behind": two existing tests extended | The whole list of registered connections, not only the staging ones, is the same after a run of single writes with one failure, and after a rollback over two tables. All four tests in the group fail if the removal is taken out. |

# To check by hand

The ticket's reproduction, on an `IsolationModule` over `MemoryTableModule`: `db.getAllConnections().length` after the first insert, after 20 autocommit updates, and after 20 `begin` / `update` / `rollback` rounds. All three now give 2.

# Validation

Engine 11,538 passing; store mode 11,531 passing; isolation 491, store 2,181 and sync 879 passing; every other package passing; lint, typecheck, `docs:check` and script tests clean.

The first engine run failed in `bench-tempdir.spec.ts`. It ran beside the store-mode run, and both use the same temp folder. The rerun without a second copy passed. Reported in `tickets/.pre-existing-error.md`.

# Known gaps

- `installConnectionLifecycleCheck`, the guard TXN-001 names, does not notice a call made to a removed connection, so it did not catch this and would not catch it returning; the two engine tests above do. It was left alone because it wraps the connection object itself, so it would also report a module that calls its own connection after removing it, which is legal.
- The loop that begins a transaction does not ask whether a connection is still registered. One removed by another connection's `begin` would get a `begin` and then nothing. No module in the tree does this.
- Three edge cases from the ticket have no test of their own: a commit that fails while applying rows, `alter primary key` over an empty overlay, and an overlay belonging to another open `Database`. All three reach `releaseOverlayTable`, by reading.
- The timings in the original ticket were not measured again. What was checked is the number of connections and calls.

# Filed separately

`backlog/bug-renaming-an-isolated-table-then-rolling-back-leaves-its-uncommitted-state`: the write, rename, rollback case the ticket set aside. It was reproduced, and it also makes a later `alter primary key` fail wrongly.
