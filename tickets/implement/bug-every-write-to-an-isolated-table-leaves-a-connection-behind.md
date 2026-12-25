---
description: Every transaction that writes to a table behind the isolation module leaves one unused connection per written table in the open database. Each later transaction calls all of them, so a program that keeps one database open and writes often gets slower with every write until it closes the database.
architecture: docs/design-isolation-layer.md
files:
  - packages/quereus-isolation/src/isolation-module.ts   # `releaseOverlayTable` 535-545; its callers 558, 756, 761, 1212, 1301, 2304
  - packages/quereus-isolation/src/isolation-types.ts
  - packages/quereus/src/core/database.ts   # `activeConnections` 166, the savepoint broadcasts 2441-2467, `removeConnectionsForTable` 2951
  - packages/quereus/src/core/database-transaction.ts   # the begin and commit loops, 267 and 340
  - packages/quereus/src/core/database-internal.ts
  - packages/quereus-isolation/test/isolation-layer.spec.ts
  - packages/quereus/test/core/connection-lifecycle-check.spec.ts
  - packages/quereus/test/core/savepoint-broadcast.spec.ts
  - docs/design-isolation-layer.md
  - docs/module-authoring-transactions.md
repro: measured on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: performance
likelihood: common
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Why

The same one-row update, after more and more earlier writes:

| Connections registered | Time |
|---|---|
| 203 | 0.38 ms |
| 2,254 | 3.1 ms |
| 4,305 | 5.7 ms |
| 6,356 | 20 ms |

Each leftover also keeps about 3.7 KB of heap. A server that commits one write a second reaches the last row in under two hours. Reads outside a transaction do not slow down, no data is lost and no result is wrong.

The first write of a transaction creates a staging table, `_overlay_<table>_<n>`, whose memory connection is registered with the `Database`. At commit or rollback, `releaseOverlayTable` destroys the staging table and leaves the connection registered. The engine removes a table's connections only on `drop table`, which a staging table never goes through, and `n` never repeats, so no later table takes the connection over.

# Expected

After a commit or a rollback, the database has the same registered connections as before the transaction, whatever the number of transactions so far.

# Direction

- `releaseOverlayTable` calls `removeConnectionsForTable` with the overlay's own schema and name, after `destroy`. Every path that discards an overlay goes through this method. The name is unique, so the user table's `IsolatedConnection`, which writes the staged rows to the underlying table, is not touched.
- The removal now happens inside the commit loop and the savepoint broadcasts, which work from a list made earlier. Both skip a connection that is no longer registered, as TXN-001 requires ("a removed connection gets no further calls"). One shared test for it (`isConnectionRegistered`), and one shared broadcast for the three savepoint operations.
- The rollback loop needs no test: it starts every rollback before the first overlay has finished being destroyed.

Nothing stored or sent changes. `BUILTIN_SEMANTICS_EDITION` stays.

# Edge cases

- `rollback to` a savepoint older than the overlay: the connection goes at once, and a later write in the same transaction stages a new overlay with a new connection.
- A commit that fails while applying rows: the overlays stay until the rollback, which releases them.
- A commit that fails after the rows were applied: the overlay connections are already gone and get no rollback. Their tables are destroyed, so there is nothing to undo.
- `drop table` inside the transaction, and `alter primary key` over an empty overlay: the old overlay's connection goes with it.
- An overlay of another open `Database` is removed from that database, through `state.db`.

Not part of this ticket: a write, then `alter table … rename to`, then `rollback` with no statement between leaves the overlay and its connection registered, because the rollback clears it under the old name. It does not grow, since the next commit with an isolated table releases every overlay of that database. It needs its own ticket.

# Tests

- `isolation-layer.spec.ts`: the registered connections are the same before and after a series of single writes, a failed write, a commit and a rollback over two tables, a rollback to an older savepoint, and `drop table`; the rows are right each time. Written first, it must fail today.
- `connection-lifecycle-check.spec.ts`: a connection removed during another one's commit gets neither a commit nor a rollback.
- `savepoint-broadcast.spec.ts`: a connection removed during a rollback-to is skipped.

# Reproduction

```js
import { Database, MemoryTableModule } from '@quereus/quereus';
import { IsolationModule } from '@quereus/isolation';

const db = new Database();
db.registerModule('isolated', new IsolationModule({ underlying: new MemoryTableModule() }));
await db.exec('create table t (id integer primary key, v integer) using isolated');
await db.exec('insert into t values (1, 0)');
console.log(db.getAllConnections().length);

for (let i = 0; i < 20; i++) await db.exec(`update t set v = ${i} where id = 1`);
console.log(db.getAllConnections().length);

for (let i = 0; i < 20; i++) {
	await db.exec('begin');
	await db.exec('update t set v = -1 where id = 1');
	await db.exec('rollback');
}
console.log(db.getAllConnections().length);
console.log(db.getAllConnections().slice(-2).map(c => c.tableName));
// today: 3, 23, 43; the last two are main._overlay_t_40 and main._overlay_t_41
// expected: the same number three times
```
