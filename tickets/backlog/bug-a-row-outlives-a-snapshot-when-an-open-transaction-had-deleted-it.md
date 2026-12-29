---
description: When a device takes a full copy of the database from the server, rows the server no longer has are removed. If a local transaction has deleted such a row at that moment and is then rolled back, the row stays on this device and no other device knows it.
architecture: docs/sync.md
files:
  - packages/quereus-sync/src/sync/snapshot-coverage.ts   # `collectAbsentKeys`, through `scanLiveColumns`
  - packages/quereus-sync/src/sync/unrecorded-rows.ts   # the other user of `scanLiveColumns`; it checks for a transaction itself
  - packages/quereus/src/core/database.ts   # `runOutsideTransaction`
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: It needs a local transaction that deletes a row during a snapshot and rolls back, and the documentation already tells applications not to write during a snapshot.
---

# What happens

After its rows are written, a snapshot removes the local rows it does not contain. `collectAbsentKeys` lists them with an ordinary query on the live table. While a transaction is open, that query runs inside it and sees its uncommitted state (`readConcurrency: 'committed'` falls back to the serialized path then).

1. Device B has row 2 in `orders`. The snapshot has an empty section for `orders`.
2. On B, a transaction deletes row 2 and stays open.
3. The snapshot lists the rows to remove. Row 2 is not seen, so it is not listed.
4. The transaction rolls back. Row 2 is in the table again, and the snapshot has already removed its sync records.

Observed on 2026-12-29 with a temporary test over `_peer-harness.ts`: the transaction was opened just before the snapshot's `footer` chunk, and row 2 was still in B's table at the end with no cell record.

The snapshot's own row writes wait until no transaction is open, and they come before the listing. So the listing is exposed only if nothing was written just before it (an emptied table, as above) or if a transaction begins between the last write and the listing.

# Expected

After the snapshot, the table holds exactly the snapshot's rows, whether the transaction commits or rolls back.

# What a fix has to deal with

The listing has to see committed rows only. `Database.runOutsideTransaction` does not fit as it is: the listing is a query, and the function's work must not call the engine. `db.eval` has no `outsideTransaction` option.

`feat-sync-bootstrap-write-gate` (backlog) would stop local writes during a snapshot. It would cover this case only if it also deals with a transaction that is already open.
