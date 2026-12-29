---
description: On in-memory tables, an update or delete whose condition or new value looked up other rows of the same table read rows the same statement had already changed, and gave wrong results without an error. It now computes every row before it writes the first one.
architecture: docs/runtime-dml.md
files:
  - packages/quereus/src/runtime/emit/dml-read-phase.ts   # new: `separateReadPhase`, `canScanAfterFirstWrite`, `drainBeforeWriting` (moved from the executor)
  - packages/quereus/src/runtime/emit/update.ts   # wraps `run`
  - packages/quereus/src/runtime/emit/delete.ts   # wraps `run`
  - packages/quereus/src/runtime/emit/dml-executor.ts   # `resolveDmlRowSource`: same behaviour, calls the moved helper with a boolean
  - packages/quereus/src/vtab/module.ts   # `scanSnapshotIsolation` comment
  - packages/quereus/src/vtab/memory/module.ts   # `scanSnapshotIsolation` comment
  - packages/quereus/test/runtime/dml-read-phase.spec.ts   # new
  - packages/quereus/test/logic/01.6-update-extras.sqllogic   # section 9
  - packages/quereus/test/logic/01.8-delete-extras.sqllogic   # section 9
  - docs/runtime-dml.md   # "Scans opened after the first write"
  - docs/sql-dml.md   # "Reads before writes" in 2.3 and 2.4
repro: verified
severity: wrong-result
likelihood: common
difficulty: easy
---

# What was wrong

The memory module lets the executor stream an update or delete: read a row, write it, read the next. A scan already open does not see those writes, but a correlated subquery opens a new scan per row, and a new scan does. A swap of two values gave 20, 20 instead of 20, 10.

# What changed

`emitUpdate` and `emitDelete` wrap their `run` in `separateReadPhase(plan, run)`. It walks the plan below the node (assignment values included, shared subtrees once) and computes every row before passing on the first when the plan holds a second table reference, to any table, or a relational node with two or more relational inputs. Otherwise `run` is returned unwrapped and streams as before.

The buffer is below the constraint checks, which still run one row at a time between the writes. An error while reading row N is thrown only after the rows before it were passed on.

The executor's read-ahead for modules without `scanSnapshotIsolation` behaves as before. `drainBeforeWriting` moved to the new file and takes a boolean instead of the savepoint mode.

# Tests added

| Test | What it verifies |
|---|---|
| `01.6` section 9 | The swap; the swap inside a transaction after an earlier update of the same rows; renumbering; a condition that reads the target through a view |
| `01.8` section 9 | A delete whose condition looks at the preceding row |
| spec: materialized view | A subquery answered from a row-maintained view over the target reads it before the writes. The test asserts that the plan uses the view |
| spec: self-referencing restricted delete | Children that sort before their parent are deleted first, so the statement still succeeds |
| spec: declared FAIL at row 2, read error at row 3 | The FAIL is reported and row 1 is kept |
| spec: plain delete | The first row is deleted before the last is read |
| spec: `separateReadPhase` | One table reference below a join reads ahead; without the join it streams |

With the read-ahead switched off, the `01.6` and `01.8` files, the materialized-view test and the `separateReadPhase` test fail. With only the hold-back of errors switched off, the FAIL test fails.

# Known limits

- `delete from a where id in (select … from b)` buffers its matching rows on memory tables even when `b` is unrelated. Memory use was not measured.
- A statement that fails on reading row N first writes the rows before it and then rolls them back, as it did when streaming.
- The materialized-view test depends on the planner keeping a per-row subquery. A planner change could make it pass without the read-ahead.
- Not covered, and named in `docs/runtime-dml.md`: `insert … select` and `on conflict do update` with a subquery on the target (now `bug-insert-select-and-upsert-subqueries-read-rows-the-statement-wrote`), subqueries in `returning`, and functions that run statements of their own.

## Review findings

**Checked**

- The implement diff, both emitters, the executor's row loop and the constraint check. The plan walk sees assignment values, seek keys and access-node table references through `getChildren`. The mutation-context values it does not see are evaluated by other nodes, not by the update or delete emitter.
- By running statements on memory tables: the swap directly, through a view (reading the table and reading the view), through a common table expression, through a two-table join view, with a changed primary key, with a mutation context, with a window function in the subquery, with `returning`, and a self-referencing cascade delete. All were right.
- Cancellation: the scan checks the signal while reading ahead and the executor checks it before each write, so a held-back abort writes nothing further.
- The position of the buffer, which the handoff had left unverified: with it moved above the constraint checks, the restricted-delete test fails, as intended.
- The docs touched (`runtime-dml.md`, `sql-dml.md`) and the `scanSnapshotIsolation` comments match the code.

**Found and fixed here**

- The new materialized-view test failed in the full suite and passed alone: it searched the detailed plan dump, which had become too long to build. It now looks for the view's table reference in the plan. No other test was cut or added.

**Filed**

- `bug-insert-select-and-upsert-subqueries-read-rows-the-statement-wrote`: the two insert cases were documented but had no ticket. Both were reproduced.
- `bug-the-detailed-plan-dump-grows-until-it-fails`: the cause of the test failure. It predates this ticket.

**Tripwires:** none added. The buffering cost is already stated in `docs/runtime-dml.md`.

**Validation:** after the fix, the full `packages/quereus` suite in memory mode (11,591 passing, 23 pending), its lint with the test type check, and `docs:check` pass. Store mode, strict modes and other packages were not rerun, since the review changed one test only.
