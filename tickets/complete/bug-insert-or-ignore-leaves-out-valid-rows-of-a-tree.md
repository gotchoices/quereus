---
description: In a table with a foreign key to itself, `insert or ignore`, `or replace`, `or fail` and `or rollback` now accept a row that is its own parent or that comes before its parent in the same statement, as a plain `insert` always did.
architecture: docs/sql-dml.md
files:
  - packages/quereus/src/runtime/emit/constraint-check.ts   # `admitWithRetry`, `admitHeldRows`
  - packages/quereus/src/runtime/held-row-order.ts   # `orderParentsFirst`, added in review
  - packages/quereus/src/runtime/row-constraints.ts   # `mayHold`, `hold`
  - packages/quereus/src/runtime/mutation-ordinal.ts
  - packages/quereus/src/planner/building/foreign-key-builder.ts   # `selfReferenceTiming`, `ownParentExpr`
  - packages/quereus/src/planner/nodes/constraint-check-node.ts   # `SelfReference`
  - packages/quereus/test/logic/41-fk-cascade-conflict-and-self-ref.sqllogic   # section 11
  - packages/quereus/test/performance-sentinels.spec.ts
  - docs/sql-dml.md   # § Conflict Resolution
---

# What it does

An `or` clause other than `abort` decides row by row, so the foreign key check ran as each row was read. For a key to the same table, the row itself and the later rows were not stored at that moment, and valid rows were left out or refused. The builder now marks such a check with `ConstraintCheck.selfReference`:

- **`or replace`**: the check waits for commit, as for a plain `insert`.
- **`or ignore`, `or fail`, `or rollback`**: a row may be its own parent. A row whose parent is missing is held and judged again after the source has ended, parents first. A row that still has no parent is dropped by `ignore`; the other two raise for the first such row in source order.

The effects a user can see (order of `returning`, `mutation_ordinal()` gaps, rows that are each other's parent) are in `docs/sql-dml.md` § Conflict Resolution.

## Review findings

**Found and fixed in this pass**

- **The retry was quadratic for a deep chain in scattered order**, such as a version history where each row points to the one before it. Measured with `insert or ignore`, one run each: 1,000 rows 5.0 s and 2,000 rows 19.7 s, against 0.04 s and 0.09 s for a plain `insert`. The handoff had measured only a binary tree, which is shallow. Held rows are now put parents first before they are judged (`orderParentsFirst`): 1,000 rows take 0.08 s and 2,000 rows 0.2 s. The order is only a hint. The real check still decides each row and passes repeat until one admits nothing, so a wrong hint costs time and not correctness. Two tests added: a 2,000-row sentinel, and a four-level RTRIM chain in section 11j where the hint does not match and the repeated passes have to do the work.
- **Dead code removed**: a held row withdrew its queued deferred checks. Under these three clauses nothing is queued, because every check is judged at once and checks that can only run at commit are refused by the builder.

**Filed**

- **`insert or replace` of a row that is its own parent can delete that row.** With `on delete cascade`, running `insert or replace into t values (1, 1)` twice leaves the table empty, without an error; with `on delete set null` the link is lost. Reproduced. By reading, the executor did the same before this ticket. The code site is the one in `bug-replace-of-referenced-parent-row-skips-restrict` (backlog), so it was added there as arm 3.

**Tripwire**

- Keys that the foreign key calls equal but the ordering hint does not (RTRIM, custom collations) still take up to one pass per level. `NOTE:` at `admitHeldRows`.

**Checked, nothing to change**

- Correctness, by running: keys of different types on the two sides, dates, a generated child column, a table with mutation context, a source that reads the target, a held row whose key already exists, a write through a view, a materialized view over the table, `limit` over the returned rows, a conflict action declared on the primary key.
- Other callers: the `on conflict do update` arm cannot meet this, because the parser refuses it together with an `or` clause. There is no `update or …`. A foreign key cannot carry its own `on conflict` action.
- Resource cleanup and errors: the source closes before the ordinal is restored; cancellation is checked per held row; `or fail` keeps, and `or rollback` undoes, what the docs say.
- `or fail` losing a valid held row when a later row breaks another rule: confirmed, raises an error, documented. Accepted as it is, since the statement stops at the violation.
- Docs: the four changed files match the code. `docs/sql-dml.md` now also says that among held rows a parent comes before its children.
- Tests of the implement stage: each part of section 11 covers a distinct behaviour; none cut.

**Validation**

All passing: every engine spec in memory mode, the logic files in store mode and under the four strict modes, the tests of all other packages, `packages/quereus` lint with test types, `tsc -b`, script tests, `docs:check`, the work-counter gate. Not run: the builds of the three bundled apps and the other packages' `typecheck` scripts.
