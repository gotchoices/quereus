---
description: A `limit`, `offset` or `order by` inside a parenthesized part of a `union`, `intersect`, `except` or `diff` was ignored on the right and applied to the whole result on the left, with no error. Each clause now covers the part it is written in.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/parser/parser.ts   # `parseQueryExpr`, `parseCompoundOperand`, `hasCompoundWideClause`, `parseCompoundTail`
  - packages/quereus/src/planner/building/select-compound.ts   # `buildCompoundSelect`
  - packages/quereus/src/planner/nodes/set-operation-node.ts   # `dataArity`
  - packages/quereus/src/planner/mutation/set-op.ts   # `leftBranchSelect`, `rightOperandWithClause`, `buildBranch`, `flaglessShape`, `isRowLimited`, `withOwnEnvironment`
  - packages/quereus/test/logic/09-set_operations.sqllogic
  - packages/quereus/test/logic/93.6-set-op-flagless-write.sqllogic
  - packages/quereus/test/property.spec.ts
  - packages/quereus/test/emit-roundtrip.spec.ts
  - docs/sql-select.md, docs/sql-select-cte.md, docs/vu-setops.md, docs/view-updateability.md
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What was done

- **Reading.** `with`, `with schema`, `order by`, `limit` and `offset` inside the parentheses of one part of a set operation cover that part only, on either side. The parser wraps such a left part as `select * from (<part>) as values_N`; the planner builds the right part with its own clauses. Without parentheses the clauses after the last part belong to the whole, also when that part starts with `with`.
- **Writing through a view.** A part with its own `limit` or `offset` makes the view read-only, and `view_info` / `column_info` say so. A part with only `order by` stays writable. Every part now sees the `with` of the set operation it belongs to (added in review).
- `BUILTIN_SEMANTICS_EDITION` was already raised for the coming release; this ticket is on its history line. The release note is in `.release-notes.pending.md`.

What users will notice is in that note: some queries return other rows for the same text, a saved view with the clause in its left part must be created again, and peers on different versions can return different rows for such a view.

# Remaining limits

- A part that has a `with` or `with schema` of its own does not get the set operation's `with` on a write. A left part is then read-only. A right part fails with `Table '…' not found` if it reads a definition of the set operation. `NOTE:` at `rightOperandWithClause`; also in `docs/vu-setops.md`.
- A statement that starts with a parenthesis takes no `order by` or `limit` after its last part. `docs/sql-select.md` gives the CTE form to use instead.

## Review findings

**Checked by reading**

- The whole implement diff, and the code it depends on: the splitting of recursive CTE bodies, `enterStoredBodyEnv`, `mapNestedSelects`, writing the syntax tree back to SQL, and the rules that fold empty relations. Building the left part without its `with` is safe: the environment of a stored body is entered once and does nothing the second time.
- The four changed docs. `docs/vu-setops.md` was corrected for the fix below.

**Checked by running** (temporary probes, removed): about 25 queries and 20 views, on the memory module.

- Correct: double parentheses, correlated limited parts, nested `with` in both directions, recursion with a limit on either part, `limit 0` and `limit ?` over a part with membership columns, and a materialized view with limited parts after inserts and deletes.
- All statements that parse came back unchanged after being written to text and read again.

**Fixed here**

- A right part could not see the `with` of its set operation on a write, and neither part of a nested set operation could see that one's own `with`. For most of these views `view_info` said `YES` and the write failed with `Table 'q' not found`. The implement handoff listed the first as a known gap; the second is the same cause. `rightOperandWithClause` now gives the clause to the right part, as `leftBranchSelect` did for the left. `withOwnEnvironment` lost its special case for a body with a `with`, and its `NOTE:` moved to the one case that remains.
- One test block for this in `93.6-set-op-flagless-write.sqllogic` (`LGW`, `LGN`).

**Filed**

- `bug-with-defaults-on-a-union-view-reaches-only-the-first-part` (backlog): `with defaults` after a union fills columns only for inserts into the first part; the others store NULL. Run and seen. It was there before this ticket and has another cause. The handoff had noted that the clause in a left part goes on the whole set operation "with no effect found"; that is part of the same fault.

**Tripwires**

- One, the `NOTE:` at `rightOperandWithClause`: a statement holds one `with` clause, so a part with its own does not get the outer one. It is a loud failure and needs a chain of clauses to lift.

**Seen and left alone**

- `(… union exists left as f …) diff …` fails with `Symbol 'f' already exists in the same scope`, with or without a limit. It is an error, not a wrong result, and unrelated to this change. No ticket.
- Under `diff` a part is planned twice, so `order by random() limit 1` could pick differently each time. Not run; the handoff says the same.
- The two backlog tickets the implement stage filed name one site each and are reproduced. No change.
- Tests of the implement stage: none removed. Each covers a query shape or a refusal that failed before.

**Validation**

- `@quereus/quereus`: 11,696 tests pass, 23 pending, none fail. Lint, which type-checks the tests, and `docs:check` are clean.
- Store mode: `09-set_operations` and the `93.4`, `93.5` and `93.6` files pass. The full `yarn test:store` was not run.
- The tests of the other packages were not run again after the review fix, which touches only `planner/mutation/set-op.ts`. They passed at the implement stage.
