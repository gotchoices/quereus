---
description: Adding a CHECK or a foreign key to an in-memory table in the middle of a transaction no longer makes the commit lose that table's rows, and a commit that cannot keep rows now fails instead of reporting success.
architecture: docs/memory-table.md
files:
  - packages/quereus/src/vtab/memory/layer/manager.ts   # commitTransaction, assertCurrentSchemaAtCommit, addConstraint, destroy
  - packages/quereus/src/vtab/memory/layer/connection.ts   # hasOpenWork (unchanged; the commit now relies on it)
  - packages/quereus/test/logic/41.8-alter-savepoint-staged-rows.sqllogic
  - packages/quereus/test/ddl-in-transaction-validation.spec.ts
  - packages/quereus/test/vtab/coordinated-commit-sibling.spec.ts
  - docs/memory-table.md
repro: verified
severity: data-loss
likelihood: unusual
difficulty: easy
---

# What changed

- **`addConstraint`** hands the new schema to the open transaction layers once, after whichever kind of constraint ran. The two calls inside the UNIQUE path are gone.
- **`commitTransaction`** raises `INTERNAL` (`assertCurrentSchemaAtCommit`) when the layer it is about to publish holds a schema object other than the table's. The check covers savepoint snapshots and ordinary pending layers, so the ticket's third form is covered too. It rolls the connection back before throwing. The sibling-rebase path keeps its existing `BUSY` for the same mismatch.
- **`destroy`** (drop table) rolls back every connection with open work, not only those with a pending layer.
- `docs/memory-table.md` and the code comments that described the old silent drop were updated, including the limit that tables committed earlier in the same `commit` stay committed.

# Where this departs from the ticket: please check

The ticket asked for `INTERNAL` at every place a snapshot was dropped. There were two: the snapshot had an outdated schema, or another connection to the same table had committed first, so the snapshot no longer sat above the committed head. The second is not a refusal the commit has to make: an ordinary pending layer in that position is rebased onto the new head. A snapshot with open work is now always wrapped in a pending layer and takes the same three-way path, so its rows are kept.

A consequence to review: such a snapshot can now also reach the `BUSY` branches and the "publish wholesale" fallback inside a coordinated commit. That fallback needs a base replaced while the transaction holds open work. By reading, `replaceBaseLayer` is called only when a materialized view is created (a new table), and `destroy` now rolls the connections back first, so I found no route to it.

# Tests

- `41.8-alter-savepoint-staged-rows.sqllogic` (memory and store): rows are read back after commit for a CHECK with `rollback to`, with a savepoint only, with a write to another table, and with a second transaction after the commit; for a foreign key; and for `add column` with an inline CHECK and an inline reference. All but the second-transaction case also check that the constraint rejects a bad row afterwards.
- `ddl-in-transaction-validation.spec.ts`: a snapshot left on an outdated schema object makes the commit fail with `INTERNAL`, and the transaction ends rolled back. The outdated schema is simulated by replacing `manager.tableSchema`, since no real path produces it now.
- `coordinated-commit-sibling.spec.ts`: rows held only in a savepoint snapshot survive another connection's commit.

Against the old `manager.ts` all three files fail; the `.sqllogic` file stops at its first new case, so the later cases were not separately seen failing.

# Validation

Engine suite in memory mode: 11,535 passing. Engine lint, including the test-file type check: clean. Store mode for the three 41.8 logic files: passing. The `isolation` (491), `store` (2,181) and `sync` (879) suites passed on the same logic, before a last edit to comments and docs and the removal of one test. No existing test had to change because of the new error.

# Known gaps

- The `destroy` change has no test. A `drop table` after a savepoint also commits without error when the change is reverted, so a plain test of that shape does not detect it. What it prevents by reading: dropped rows being published into the destroyed table, possibly with change events.
- The full store-mode suite was not run, only the three 41.8 files.
