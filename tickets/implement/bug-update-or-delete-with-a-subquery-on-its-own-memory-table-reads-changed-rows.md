---
description: On in-memory tables, an update or delete whose condition or new value looks up other rows of the same table reads rows that the same statement has already changed. Swapping two values loses one of them, renumbering gives every row the same number, and a delete leaves rows it should remove. There is no error.
architecture: docs/runtime-dml.md
files:
  - packages/quereus/src/runtime/emit/dml-executor.ts   # `moduleHasScanSnapshotIsolation` (203-207), `drainBeforeWriting` (227), `resolveDmlRowSource` (269), its callers for update (1624) and delete (1813)
  - packages/quereus/src/runtime/emit/update.ts   # `emitUpdate`
  - packages/quereus/src/runtime/emit/delete.ts   # `emitDelete`
  - packages/quereus/src/vtab/memory/module.ts   # `scanSnapshotIsolation = true` (line 460)
  - packages/quereus/src/vtab/module.ts   # what that flag promises (lines 210-235)
  - packages/quereus/test/logic/01.6-update-extras.sqllogic
  - packages/quereus/test/logic/01.8-delete-extras.sqllogic
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: common
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table tasks (id integer primary key, swap_with integer, pos integer) using memory;
insert into tasks values (1, 2, 10), (2, 1, 20);
update tasks set pos = (select b.pos from tasks b where b.id = tasks.swap_with);
```

| Statement | Expected | Today |
|---|---|---|
| the swap above | 20, 10 | 20, 20 |
| `update t set pos = (select count(*) from t b where b.pos <= t.pos)` on 30, 20, 10 | 3, 2, 1 | 3, 3, 3 |
| `delete from t where exists (select 1 from t s where s.x = t.x - 1)` on 1 to 5 | 1 is left | 1, 3, 5 are left |

# Why

The executor streams an update or delete when the module sets `scanSnapshotIsolation`: read a row, write it, read the next. The flag promises that a scan **already open** does not see later writes, and the memory module keeps that promise. A correlated subquery opens a **new** scan for each row, and so does the inner side of a nested-loop join that the subquery was turned into. A new scan starts from the pending layer, which holds what the statement has written so far. It has to: a transaction sees its own changes.

Only the memory module sets the flag. For every other module the executor reads all rows before it writes, so these statements are right there. That includes a memory table behind the isolation wrapper, which hides the flag (`packages/quereus-isolation/src/hook-policy.ts`, line 154).

# Expected

The condition and the new values of an update or delete are computed from the data as it was before the statement. Earlier statements of the same transaction stay visible.

# Direction

When the plan under an `UpdateNode` or `DeleteNode`, new values included, can open a scan after the first write, compute every row before the first one is passed on.

- A new file `runtime/emit/dml-read-phase.ts` holds `separateReadPhase(plan, run)`, which wraps the `run` of the two emitters, and `drainBeforeWriting`, moved from the executor.
- **When to read ahead.** Walk the plan with a visited set, since references to a common table expression share a subtree. Read ahead when either is true:
  1. The plan holds a second `TableReferenceNode`. Any table counts, not only the target. The statement also writes the materialized views over the target and, through foreign keys, child tables, and the optimizer may answer a subquery on the target from such a view.
  2. Any relational node in it has two or more relational children (`getRelations().length >= 2`). This covers a plan with one table reference where the target is the inner side of a join, for example with a `values` list or a table function outside, and is opened again for each outer row (the mirrored index nested loop in `rule-join-physical-selection.ts`). No statement is known that gets such a plan today: a plain `where k in (select value from json_each(…))` keeps the target outside. The rule costs one line and keeps the next join rule from bringing the fault back.
- A plain condition on the target has one reference and no join, so it still streams.
- **The buffer goes below the constraint checks,** in the two emitters and not in the executor. The checks run one row at a time between the writes, and a self-referencing `on delete restrict` depends on that: it has to see that the statement has already deleted a row's children. Reading ahead in the executor would refuse deletes that work today.
- An error while reading row N is held back until the rows before it were passed on, so it takes effect at its own row, as when streaming. A table that declares `on conflict fail` depends on this.
- The executor's own read-ahead for modules without the flag does not change. Such a statement buffers the same row arrays twice, which costs one array of references.

State the rule in `docs/runtime-dml.md` and `docs/sql-dml.md`, and say at `scanSnapshotIsolation` that it covers open scans only.

# What does not change

Nothing stored and nothing sent between peers changes, and no result of a query changes, so `BUILTIN_SEMANTICS_EDITION` need not rise. Rows that such a statement wrote wrongly stay as they are. The statement now holds its matching rows in memory when it reads a second table.

# Not covered

Each of these still reads rows the statement has written. Name them in the documentation; they need designs of their own.

- `insert into t select … from t` with a correlated subquery on `t`. An insert never reads ahead, on any module, and its column defaults may depend on running row by row (`mutation_ordinal()`).
- `insert … on conflict do update` whose `set` or `where` has a subquery on the target.
- A subquery in `returning`.
- A function that reads tables through a statement of its own. Its reads are not in the plan.

# Tests

- `01.6-update-extras.sqllogic`: the swap (fails today with 20, 20), the renumbering, a condition through a view over the target, the swap inside a transaction after an earlier update of the same rows.
- `01.8-delete-extras.sqllogic`: the delete above.
- `test/runtime/dml-read-phase.spec.ts` (new): a materialized view over the target that answers the subquery; a self-referencing restricted delete that works today and still does; an error at row 3 after two rows of an `on conflict fail` table; a plain delete still passes its first row on before it reads the last.
- The same file: rule 2, tested on `separateReadPhase` with a hand-built plan of one table reference below a join.
