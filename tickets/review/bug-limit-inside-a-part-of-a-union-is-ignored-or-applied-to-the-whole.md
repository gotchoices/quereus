---
description: A `limit`, `offset` or `order by` inside a parenthesized part of a `union`, `intersect`, `except` or `diff` was ignored on the right and applied to the whole result on the left, with no error. Each clause now covers the part it is written in.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/parser/parser.ts   # `parseQueryExpr`, `parseCompoundOperand`, `hasCompoundWideClause` (new), `parseCompoundTail`
  - packages/quereus/src/planner/building/select-compound.ts   # `buildCompoundSelect`
  - packages/quereus/src/planner/nodes/set-operation-node.ts   # `dataArity`
  - packages/quereus/src/planner/mutation/set-op.ts   # `leftBranchSelect`, `rightBranchSelect`, `buildBranch`, `isOperandWritable`, `isWritableLeafLeg`, `flaglessShape`; new `isRowLimited`, `withoutOrderBy`, `withOwnEnvironment`
  - packages/quereus/src/planner/util/set-op-wrapper.ts, packages/quereus/src/func/builtins/schema.ts   # comments only
  - packages/quereus/src/schema/derivation-stamp.ts   # history line only
  - packages/quereus/test/logic/09-set_operations.sqllogic   # last section
  - packages/quereus/test/logic/93.6-set-op-flagless-write.sqllogic   # last section
  - packages/quereus/test/property.spec.ts
  - packages/quereus/test/emit-roundtrip.spec.ts
  - docs/sql-select.md, docs/sql-select-cte.md, docs/vu-setops.md, docs/view-updateability.md
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What changed

**Reading**

- `parseCompoundTail` also wraps a parenthesized left part as `select * from (<part>) as values_N` when it has its own `with`, `with schema`, `order by`, `limit` or `offset`. A bare `select … with schema s union …` is not wrapped and still sets the path for every part.
- `with schema` was not in the ticket. It is the same fault: `(select id from t with schema "temp") union all select id from t` read `temp.t` in both parts. Without it the answer would also have depended on whether the left part had a `limit`.
- A part without parentheses that starts with `with` now leaves the clauses after it to the whole compound (new parameter of `parseQueryExpr`).
- `buildCompoundSelect` builds the right part with its own clauses. It also takes the compound's `with` off the left part, whose definitions are already in scope, so that the wrapper is recognized under a leading `with`.
- `dataArity` looks below `SortNode` and `LimitOffsetNode`. Before, a limited part with membership columns failed with `SET operation column count mismatch`.

**Writing through a view**

- A part with its own `limit` or `offset` is refused: `unsupported-limit` with membership columns, the existing refusal without, and `NO` in `view_info` and `column_info`. A part with only `order by` stays writable.
- `withOwnEnvironment` is new. A write copies a part's sub-selects into a base-table statement, where they look names up in the environment of the whole body. A `with` that now stays inside its part would be missing there, and the write failed with `Table 'q' not found`. The helper gives those sub-selects the part's own `with` and `with schema`.

`BUILTIN_SEMANTICS_EDITION` stays at 2: it is 1 at tag v6.4.0, so an earlier change already raised it for the coming release. This ticket's name is added to that history line. A note is in `.release-notes.pending.md` (ignored by git), under "Wrong results fixed".

# Tests

- `09-set_operations.sqllogic`, last section: the ticket's two queries; `offset`; a sort column the part does not select; three limited parts; the part's clauses together with the whole's; a filter above that must not move below the limit; a right part that starts with `with`, and the parse error for `with schema` after it; a left `with` with the name of a table the right part reads; a nested `with` under an outer one; `with schema` on a parenthesized and on a bare left part; a compound part with and without membership columns; `values`; `intersect`, `except`, `diff`; the start rows of a recursion; `insert … select`; a view.
- `93.6-set-op-flagless-write.sqllogic`, last section: a limited part on either side makes the view read-only and leaves the tables alone; with only `order by` it stays writable, also when the left part has its own `with` that its sub-select reads.
- `property.spec.ts`, `a branch with its own LIMIT makes the view read-only; one with only ORDER BY stays writable`: the reason, `view_info` and `column_info` for a limited left, right and nested part of a view with membership columns.
- `property.spec.ts`, `a parenthesized LEFT leg keeps each of its own clauses in a wrapper`: the parsed shape for each of the five clauses.
- `emit-roundtrip.spec.ts`: the left form survives writing and reading; a limit of the whole after a right part that starts with `with` stays on the whole.

# Validation

- `@quereus/quereus`: all tests pass (`logic.spec.ts` 419, other root specs 2,687 and 2,740, subdirectories 5,850 with 23 pending). They ran in four parallel parts. Lint, which type-checks the tests, is clean.
- `yarn build`, the tests of all other packages, `test:scripts` and `docs:check` pass.
- Store mode: only `09-set_operations` and `93.6-set-op-flagless-write` were run, and pass. The full `yarn test:store` was not run.
- The two cases the ticket asked to run first, a limited part with membership columns and a limited part under `diff`, failed before the change (an error and no rows) and are right now.

# Look at these first

- `leftBranchSelect` and `withOwnEnvironment` in `set-op.ts`. They are the least direct part of the change, and the ticket did not ask for `withOwnEnvironment`.
- When the body starts with `with` and the left part has a `with` or `with schema` of its own, the left part stays wrapped and the view is refused for writes. The form with `with schema` was writable before.

# Known gaps

- When the body starts with `with`, a sub-select in a right part that reads a `with` still fails on write with `Table 'q' not found`, as before this change. The environment holds one `with` clause; a `NOTE:` at `withOwnEnvironment` says what would lift it.
- Under `diff` each part is planned twice, once for each direction. A part whose rows are not fixed, such as `order by random() limit 1`, could differ between the two. Read in the code, not run, and not new.
- `with defaults` inside a parenthesized left part still goes on the whole compound. No effect was found by reading; not run.
- A statement that starts with a parenthesis still takes no `order by` or `limit` after its last part, as the ticket says.

# What users will notice

- `(select … order by x) union all select …` sorts the left part only, no longer the whole result.
- A limit in the start part of a recursion limits the start rows and no longer ends the recursion.
- `with schema` after an unparenthesized right part that starts with `with` is a parse error.
- A data-modifying `with` inside a parenthesized left part is refused, as it already was on the right.
- A stored view with the clause in its right part returns other rows for the same text. One with it in its left part was saved with the clause already moved and stays wrong until it is created again; `apply schema` does that once for a declared view. Stored rows of a materialized view of the first kind are computed again at the first open, in `@quereus/store` too: `bug-the-key-value-store-keeps-view-rows-an-older-engine-computed`, which the original ticket still waited for, is done. That reopen was not run for this shape.
- Two peers on different versions return different rows for such a view.

# Filed

Both were found while testing, exist without this change and have other causes:

- `bug-a-with-clause-in-parentheses-is-lost-under-another-with` (backlog)
- `bug-membership-columns-are-missing-over-slow-storage` (backlog), also added as evidence to `debt-physical-node-row-layout-matches-attributes`
