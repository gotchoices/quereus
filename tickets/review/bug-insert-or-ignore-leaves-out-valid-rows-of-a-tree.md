---
description: In a table with a foreign key to itself, `insert or ignore`, `or replace`, `or fail` and `or rollback` now accept a row that is its own parent or that comes before its parent in the same statement, as a plain `insert` always did. Please review the change.
architecture: docs/sql-dml.md
files:
  - packages/quereus/src/runtime/emit/constraint-check.ts   # `admitWithRetry`, `admitHeldRows`, the row loop
  - packages/quereus/src/runtime/row-constraints.ts   # `mayHold`, `hold`, the `selfReference` branches in `checkCheckConstraints`
  - packages/quereus/src/planner/building/foreign-key-builder.ts   # `selfReferenceTiming`, `ownParentExpr`, `isSameTable`
  - packages/quereus/src/planner/nodes/constraint-check-node.ts   # `SelfReferenceTiming`
  - packages/quereus/src/runtime/mutation-ordinal.ts   # `stampMutationOrdinal`, moved out of dml-executor.ts
  - packages/quereus/src/planner/building/insert.ts
  - packages/quereus/src/runtime/emit/dml-executor.ts
  - packages/quereus/test/logic/41-fk-cascade-conflict-and-self-ref.sqllogic   # section 11
  - docs/sql-dml.md   # § Conflict Resolution
  - docs/sql-constraints.md
  - docs/runtime-dml.md
  - docs/vu-mutation-context.md
repro: verified
difficulty: medium
---

# What was wrong

An `or` clause other than `abort` makes the foreign key check run as each row is read. For a key that points to the same table, the row itself and the later rows are not stored at that moment, so valid rows were left out (`or ignore`) or refused (the others). Reproduced on this tree before the change.

# What it does now

The builder marks such a check with `ConstraintCheck.selfReference`, which says when it is judged:

- **`commit`** for `or replace`: deferred to commit, as for a plain `insert`.
- **`retry`** for `or ignore`, `or fail`, `or rollback`: judged as the row is read. A row whose parent is missing is held, and judged again after the source has ended. Passes over the held rows alternate direction, from the last row first, until one admits nothing. What is left has no parent: `ignore` drops it, the other two raise for the first such row in source order.

# Differences from the ticket's direction

- **NULL in the referenced column.** The ticket gave the check for "the row is its own parent" as `NEW.id = NEW.pid`. When the key references a UNIQUE column that is NULL, that comparison is NULL, and a check that evaluates to NULL passes, so a row without a parent would have been admitted. `ownParentExpr` adds `NEW.<ref> is not null` terms. Section 11h covers it and fails without them.
- **`selfReference` is `'commit' | 'retry'`, not a flag,** so the clause is read in one place (the builder) and the extra comparison and the retry cannot disagree.
- **A held row keeps its source ordinal** and gets it back when it is passed on. Without that, a statement fed by the returned rows (`insert into log … select … from (insert or ignore … returning …)`) got the same `mutation_ordinal()` twice. Section 11l covers it.
- **A row that also fails another check is decided at once** and not held.
- `stampMutationOrdinal` now closes its source before it restores the ordinal. The two wrappers nest, and in the old order the inner one would have restored last when a consumer stops early. No test covers this order.

# Tests

All in section 11 of `41-fk-cascade-conflict-and-self-ref.sqllogic`; section 1 is unchanged.

| Part | Verifies |
|---|---|
| 11a | `(n,n)` and child before parent under all four clauses |
| 11b | `or ignore`: four levels children first, with `returning` order; mixed order; `(2,1),(3,2),(4,3),(1,null)` |
| 11c | a row without a parent, and its child, are still left out |
| 11d | `or fail` keeps the valid rows on both sides of the failing one; `or rollback` keeps nothing, earlier rows of the transaction included |
| 11e | `or replace`: the last row with a key wins; a missing parent fails at commit |
| 11f | two rows that are each other's parent: left out by `or ignore`, accepted by plain `insert` and `or replace` |
| 11g | a parent dropped for a duplicate UNIQUE value counts as missing |
| 11h | a NULL referenced column is nobody's parent |
| 11i, 11j, 11k | a key of two columns; a NOCASE key; two keys to the same table |
| 11l | `mutation_ordinal()` with held rows, direct and through a statement fed by them |

The `is not null` terms, the source numbering and the restored ordinal were each removed in turn; section 11 failed each time.

# Validation

Passing: all engine specs in memory mode, the logic files in store mode, all other packages, the logic files under the four strict modes, `docs:check`, eslint and test types for `packages/quereus`, `tsc -b`, the script tests, the work-counter gate. The suites were run in shards side by side, with the performance sentinels alone. `yarn check` was not run as one command; the three bundled apps were not built, and the other packages' `typecheck` scripts were not run.

# Known limits, for the reviewer to weigh

- **`or fail` can lose a valid held row.** If a later row breaks another rule (a CHECK, say) while a row is held, the statement stops and the held row is not written, though it came first. An error is raised, so it is not silent, and `docs/sql-dml.md` says so. Seen with `(2,1),(1,null),(3,1,<bad check>)`: only row 1 stays. No test pins it.
- **Two or more rows that are each other's parent** are treated as rows without a parent, as the ticket decided. Documented.
- **Held rows stay in memory** until the source ends.
- **Number of passes.** At most the depth of the held tree plus one. Parked as a `NOTE:` at `admitHeldRows`. One run each of 4,000 rows in a binary tree: 253 ms parents first, 334 ms children first, 771 ms shuffled.
- **Logical (lens) tables** with a foreign key to themselves refuse these clauses with an error that names the rule, before and after this change. Not touched. An insert through a plain view works like one into its table (checked by hand, no test).
- The order "a row is written before the next is pulled" was read in `runInsert` and holds in the tests on the memory and LevelDB modules. Other modules were not checked.
