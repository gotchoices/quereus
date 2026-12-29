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

# For the reviewer

- The restricted-delete test guards where the buffer sits. It was not checked by moving the buffer above the constraint checks to watch it fail.
- An aggregate materialized view did not show the fault with the read-ahead off, so the test uses a filter view, and its range condition is there to avoid a plan that reads the view once into a hash table. A planner change could make the test pass without the read-ahead.
- The rule is broad on purpose: `delete from a where id in (select … from b)` now buffers its matching rows on memory tables even when `b` is unrelated. Memory use was not measured.
- Held-back errors apply in every savepoint mode here, so a statement that fails on reading row N first writes the rows before it and then rolls them back, as it did when streaming.
- Still not covered, and named in `docs/runtime-dml.md`: `insert … select` with a correlated subquery on the target, subqueries on the target in `on conflict do update`, subqueries in `returning`, and functions that run statements of their own.

# Validation

All passed: every `packages/quereus` spec in memory mode, `logic.spec.ts` in store mode, `logic.spec.ts` plus `test/runtime` in the four strict modes, every other package's tests, `test:scripts`, the `packages/quereus` lint with its test type check, `tsc -b tsconfig.build.json`, `docs:check` and `bench:gate`. Not run: the bundled app builds (`build:ui`, `build:vscode`, `build:web`), and the rest of the `packages/quereus` specs in store and strict modes.
