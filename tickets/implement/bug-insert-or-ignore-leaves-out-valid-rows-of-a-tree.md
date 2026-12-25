---
description: In a table with a foreign key to itself, `insert or ignore` silently leaves out a valid row that is its own parent or that comes before its parent in the same statement. `or replace`, `or fail` and `or rollback` refuse the same rows with a foreign key error. A plain `insert` accepts them.
architecture: docs/sql-dml.md
files:
  - packages/quereus/src/runtime/row-constraints.ts   # `checkCheckConstraints` (312-414): lines 351-359 bring the check forward, 402-410 act on it; `RowConstraintResult` (78)
  - packages/quereus/src/planner/building/foreign-key-builder.ts   # `buildChildSideFKChecks` (223-346), `synthesizeFKExistsExpr` (73-95)
  - packages/quereus/src/planner/building/insert.ts   # 1037-1043, where the statement's `or` clause is known
  - packages/quereus/src/planner/nodes/constraint-check-node.ts   # `ConstraintCheck`
  - packages/quereus/src/runtime/emit/constraint-check.ts   # the row loop (129-165)
  - packages/quereus/src/runtime/emit/dml-executor.ts   # `stampMutationOrdinal` (1286-1302)
  - packages/quereus/test/logic/41-fk-cascade-conflict-and-self-ref.sqllogic
  - docs/sql-dml.md   # § Conflict Resolution (45-51)
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: data-loss
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

`create table tree (id integer primary key, pid integer null references tree(id))`, empty each time:

| Rows | Plain `insert` | `or ignore` today | `or replace`, `or fail`, `or rollback` today |
|---|---|---|---|
| `(1,1)` | 1 row | 0 rows, no error | foreign key error |
| `(2,1),(1,null)` | 2 rows | only row 1, no error | foreign key error |

With the parent listed first every form works.

# Why

The check that a parent exists normally waits for commit. Every `or` clause except `abort` brings it forward to the moment the row is read, because the clause has to decide row by row. That is right for a parent in another table. For a parent in the same table, the row itself and the later rows are not stored yet, so the check does not find them.

# Expected

`or ignore` leaves out a row when its parent is neither in the table, nor the row itself, nor a row of the same statement. A row that has no parent is still left out, as `docs/sql-dml.md` says and section 1 of the test file checks.

# Direction

Mark the check of a foreign key that points to its own table (`selfReference` on `ConstraintCheck`, set in `buildChildSideFKChecks`), and treat it by the clause:

- **`or replace`: leave it for commit,** as a plain `insert` does. `replace` does not relax foreign keys, and its rows must keep their order, because the last one wins.
- **`or ignore`, `or fail`, `or rollback`: hold a row whose parent is missing, and try it again when the source has ended.**

For the second group:

1. The builder adds the row itself to the check: `NEW.pid is null or NEW.id = NEW.pid or exists (…)`. The comparison is built as SQL from the two columns, so it follows their types and collations as the lookup does. It is added for these clauses only. In a check that runs at commit it would be wrong: a later update of the key can leave the queued row out of date.
2. When this check fails, `evaluateRowConstraints` reports "hold" in place of "skip" or an error, unless the caller says that this is the last try.
3. `emitConstraintCheck` keeps the held rows. After the source has ended it goes through them again, first from the last to the first, then forward, and so on in turns, until a whole pass admits none. Each admitted row is passed on and written before the next one is tried. A list with the children first takes one pass, and a list ordered downwards takes at most two.
4. The rows that are left have no parent. `ignore` drops them, the others raise for the first one in the order of the source.

The held rows go through the same check and the same table, so nothing has to copy the rules for key equality, and a parent that was itself left out, for a duplicate value in a unique column say, is seen as missing.

**`mutation_ordinal()`.** The executor counts the rows it is handed. A held row is read and not handed on, so the next row would get the same number and, from a default such as `max(id) + mutation_ordinal()`, the same key. For a statement that can hold rows, `emitConstraintCheck` wraps its own source in `stampMutationOrdinal`, so the number counts source rows.

Considered and not taken:

- **Leave the check for commit in every form.** Then `or ignore` would fail the whole transaction for a row without a parent.
- **Write a held row directly after its parent, by looking up keys in a map of the held rows.** It keeps the rows nearer to their order and settles two rows that are each other's parent. It needs its own rule for when two keys are equal, next to the one the check uses, and it does not notice a parent that was left out for another reason unless it is told.

# What else changes

- A held row is written, and returned by `returning`, after the other rows of the statement.
- `or replace` with a missing parent now fails at commit. This is visible only inside an explicit transaction.
- `or fail` and `or rollback` with a missing parent fail when the source has ended and not at the row. `or fail` therefore also keeps the valid rows that came after it.
- When a held row and a later row have the same key, the later row is written and `or ignore` drops the held one. Today the held one is dropped as well.
- With `or ignore` and the like on such a table, `mutation_ordinal()` leaves a gap for a skipped row.
- A foreign key to another table is not affected.
- No storage or message format changes. `BUILTIN_SEMANTICS_EDITION` does not rise: only what a write accepts changes, and no query result over stored rows does.

# Not covered

- **Two or more rows that are each other's parent** (`(1,2),(2,1)`) are still left out by `or ignore` and refused by the others. Neither can be written before the other has been checked. A plain `insert` accepts them. `docs/sql-dml.md` should say so.
- `bug-replace-of-referenced-parent-row-skips-restrict` (backlog) is about a parent row that `or replace` removes. It is a different fault.
- A default that reads the table itself does not see the rows that are held.

# Tests

A new section in `41-fk-cascade-conflict-and-self-ref.sqllogic`:

- The two inputs of the table above under all four clauses.
- `or ignore`: children first over four levels; a mixed order; `(2,1),(3,2),(4,3),(1,null)`; one row without a parent among valid ones, and a child of that row; a parent left out for a duplicate value in another unique column, whose child is left out too.
- A key of two columns; a NOCASE key where the child is spelled differently; two foreign keys to the same table in one row.
- `or fail`: the valid rows are there after the error. `or rollback`: nothing is there.
- `or replace` of a row by a later row with the same key, with the children first.
- `(1,2),(2,1)`: left out by `or ignore`, accepted by a plain `insert`.
- `returning` with a held row; a default with `mutation_ordinal()` and a held row gives different keys.
- Section 1 stays as it is.

# Not verified

- That the pull of the next row never starts before the previous row is written, for every storage module. It was read in `runInsert`, which does not drain the source of an insert. The same holds today for a parent listed first.
