---
description: A commit no longer puts back old values of columns its transaction did not change. When another connection or a sync process changed a different column of the same row in the meantime, that change now survives.
architecture: docs/design-isolation-layer.md
files:
  - packages/quereus/src/vtab/table.ts   # `UpdateArgs.changedColumns`
  - packages/quereus/src/runtime/emit/dml-executor.ts   # `changedColumnNames`, used at both update sites and by the change events
  - packages/quereus-isolation/src/changed-columns.ts   # new: what a staged row stores, and the merge
  - packages/quereus-isolation/src/flush.ts   # `planLiveWrites`, the write order, `assertMergedWriteOk`
  - packages/quereus-isolation/src/isolated-table.ts   # `update`, `encodeChangedColumns`, `makeTombstoneRow`, `toOverlayRow`
  - packages/quereus-isolation/src/isolation-module.ts   # `createOverlaySchema`, `changedColumnsColumn`
  - packages/quereus-isolation/src/alter-migration.ts   # `forwardColumnShapeToOverlay`, `assertColumnNameNotPrivate`
  - packages/quereus-isolation/src/overlay-rows.ts, packages/quereus-isolation/src/pk-probe.ts, packages/quereus-isolation/src/isolation-types.ts
  - packages/quereus-isolation/test/commit-changed-columns.spec.ts   # new
  - packages/quereus-store/test/isolated-store.spec.ts
  - packages/quereus-sync/src/sync/local-write-tracker.ts   # comment only
  - docs/design-isolation-layer.md, docs/design-isolation-challenges.md, docs/module-authoring-mutations.md, docs/mv-ingestion.md
difficulty: hard
---

# What was built

- **Engine.** Every `update` call to a module carries `changedColumns`, the names of the columns whose value the statement changed. This covers plain updates, the `do update` arm of an upsert and foreign key cascades. Absent means "take every column as changed".
- **Isolation layer, while the transaction is open.** The staging table (the "overlay") has a second private column after the deletion marker, `<marker name>_changed_columns`. It holds the list for each staged row, and later updates of the same row add to it. NULL means "every column": inserted, replaced, moved, deleted and revived rows, and updates without a list. `add column` and `rename column` refuse the new name, as they do the marker's.
- **Isolation layer, at commit.** A row with a list is written as the committed row found at that moment with only the listed columns replaced, and the list is passed on. If no row is found, another connection deleted it and nothing is written. Rows without a list are written whole, as before.
- **Unique keys.** If the merge altered a column that a unique constraint (or its partial predicate) reads, the row is written last, with the module's own check on. A conflict fails the commit with a constraint error that names the other connection.

# Where this differs from the ticket

1. **The list holds column ids, not names.** With names, `update t set a = …; alter table t rename column a to b; alter table t rename column c to a` leaves a list that points at the wrong column, and the transaction's own change is lost. `ConnectionOverlayState.columnIds` maps ids to positions, and `add column` and `drop column` keep it in step. The test "rename column keeps the change, also when another column takes the old name" covers it.
2. **A dropped column falls out of the list.** The ticket wanted the whole row written in that case. Ids tell a drop from a rename, so the other columns can still be kept.
3. **A column added in mid-transaction with a value computed per row counts as changed in every list.** `default (new.title || '!')` was computed from the staged title, so the committed row's value would be wrong. The cost is that another connection's commit to that new column is overwritten, also for rows staged after the `alter table`. A `NOTE:` in `changed-columns.ts` says how to narrow it.
4. **The second unique check runs only when the merge touched a column a unique constraint reads.** The ticket wanted it for every merged row. Two rows that exchange a unique value cannot pass a row-by-row check, so that rule would have failed valid commits whenever someone else edited an unrelated column.

# Known limits

- Two rows that both need the second check can collide in passing, each taking a value the other is about to give up. The commit then fails although the final rows are valid, and a retry succeeds. `NOTE:` in `flush.ts`. Not tested.
- A `check` over two columns, a foreign key over several columns and a stored generated column are not evaluated again for a merged row. Documented.
- A materialized view can lack the other writer's column if that change was reported while the transaction was open. Documented in `docs/mv-ingestion.md`.
- A module whose reads show the state as of the transaction's begin still has the fault until it writes only the listed columns. No module in this repository does that.
- Found on the way and not fixed here: the memory module ignores `trustedWrite`, so exchanging unique values over an isolated memory table fails at commit, with or without this change. Filed as `bug-exchanging-unique-values-in-a-transaction-fails-on-isolated-memory-tables` (backlog).

# Tests

`packages/quereus-isolation/test/commit-changed-columns.spec.ts` uses two databases over one shared in-memory module. Run against the old isolation source, 16 of its 21 tests fail. The other five hold behaviour that must not change.

- Sixteen cases start from one row and give the row expected after the commit: the ticket's example; both sides set one column; two updates of one row; a savepoint rolled back; a value changed and changed back; `set title = title`; an upsert; `insert or replace`; delete then insert; a key change; the row deleted elsewhere; and five `alter table` cases (add, add with a computed value, drop with a savepoint, drop of the changed column, rename).
- A key change that cascades writes only the child's foreign key.
- Two unique-key failures, one over two columns and one through a partial index. Each checks the error and that nothing was stored.
- A module that records its arguments sees the right lists with and without the isolation layer, including a generated column and an empty list.

`packages/quereus-store/test/isolated-store.spec.ts`: a swap of unique values commits while another connection changed a different column of both rows. It is in the store package because of the memory module's fault above.

Changed tests in `isolation-layer.spec.ts`: one expected column list has the new private column, and the reserved-name test also tries the second name. The tests that build overlay rows by hand with one private value work unchanged, because a missing second value reads as "every column".

# Validation

- Passing: the tests of every workspace package, `test:store` and `test:columns-strict` for the engine (both run in parallel parts that together cover all spec files), lint, typecheck, `docs:check` and `bench:gate`. After the last code change, which made the flush resolve each distinct list once, these were run again: the isolation, store and sync suites, `logic.spec.ts` in store mode, `test:columns-strict`, `bench:gate`, lint, and the isolation and store typechecks.
- Not run: `yarn build` for the three bundled apps, and the `fork-strict`, `context-strict` and `repr-strict` modes.
- The ticket's sync reproduction, run once and not kept, gives `a = 1, b = 9` on both peers.
- Cost of `update t set c0 = c0 + 1` over 100,000 rows with ten columns, median of five runs: engine 1,880 ms with the list and 1,924 ms without; isolated memory table 4,753 ms now and 4,590 ms before, with overlapping ranges. The list is therefore computed for every module.

# Worth a close look

- `planLiveWrites` and `mergeOntoCommitted`. The merge returns the staged row itself when nothing differs, and the caller relies on that identity to decide whether a second check is due.
- The places in `IsolatedTable.update` that store NULL instead of a list.
- `argsForOverlay` drops `changedColumns` on purpose. An overlay module that writes only listed columns would otherwise miss the private ones.
