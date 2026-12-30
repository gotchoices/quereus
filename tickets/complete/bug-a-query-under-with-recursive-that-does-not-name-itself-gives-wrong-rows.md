---
description: In a `with recursive` clause, a named query that does not refer to itself was still run as a recursion and gave wrong rows. It is now planned as an ordinary one, and a real recursion may start from several lists.
architecture: docs/sql-select-cte.md
files:
  - packages/quereus/src/planner/analysis/recursive-cte-shape.ts   # `isRecursiveCte`, `splitRecursiveCte`
  - packages/quereus/src/planner/building/with.ts   # `buildCommonTableExpr`, `buildRecursiveCTE`, `buildRecursiveCase`
  - packages/quereus/src/planner/building/dml-target.ts
  - packages/quereus/src/planner/mutation/scope-transform.ts   # `withClauseCteScopes`, `onCte` in `transformScopedQuery`
  - packages/quereus/src/schema/derivation-stamp.ts   # history line only
  - packages/quereus/test/logic/13.1-cte-multiple-recursive.sqllogic
  - packages/quereus/test/logic/93.4.5-view-mutation-subquery-scope.sqllogic
  - packages/quereus/test/logic/93.4.8-view-mutation-cte-and-subquery-target.sqllogic
  - docs/sql-select-cte.md
  - docs/vu-operators.md
severity: wrong-result
likelihood: unusual
difficulty: medium
---

# What was built

`recursive-cte-shape.ts` answers two questions from the syntax tree: does a member of a `with recursive` clause recurse, and which queries of its body start the recursion and which repeat. The query builder, the resolver of a write's target and the write-through scope analysis all ask it. A member that does not recurse is planned as under plain `with`. Starting queries are joined into one base case and recursive queries into one step. The rules for users are in docs/sql-select-cte.md § 3.7.2.

Three forms are errors: a self-reference to the right of `except` / `intersect` / `diff`; a `union` below a `union all` that covers a starting and a recursive query both; and, added in review, membership columns (`union exists left as f`) on an operator that joins a recursion.

# Review findings

**Read:** the whole implement diff (`ticket(implement): bug-a-query-under-with-recursive-that-does-not-name-itself-gives-wrong-rows`) before the handoff text, then the code it depends on: the parser's compound grouping, `traverseAst`, `buildWithContext`, `buildSelectStmt`, `transformScopedQuery`, the runtime of a recursion, and every other reader of the `recursive` keyword in `packages/quereus/src`.

**Run by hand:** 26 queries in a throwaway script: `values` in each position, parentheses around some or all queries, mixed operators, `order by` and `limit` on the whole body, a correlated recursion, a recursion read twice, a chain of two recursive members, a write as a later query, membership columns. All answers matched the documented rules except the first finding below and one case of a known fault: a step that reads itself in two subqueries still runs to the iteration limit (`bug-a-recursion-that-reads-itself-in-an-in-list-or-twice-gives-wrong-rows`).

**Fixed in this pass (minor):**

- Membership columns on an operator that joins a recursion were dropped without a message; the handoff listed this as a known gap. It is an `UNSUPPORTED` error now, on the first operator and on a later one that is taken apart. Two test cases and a row in the docs table.
- The docs said how a chain without parentheses groups, but not that one with each later query in parentheses groups from the left. There `a union all (step) union all (b)` has its step inside the first query, and fails with "table not found" (as before this ticket). A sentence says so and advises the order that works.
- The comment on `isRecursiveCte` left out the body's own `with`, where the member's name also means an outer object.

**The points the handoff asked about — agreed:**

- The three extra faults (the body's own `with` and `with schema` cover the step; a step's own `with` resolves the recursion's name; the first query of a recursion in the write-through analysis) are at the same sites, gave wrong rows, and each has a test.
- `a union all step1 union step2` is accepted. That is what the grouping `a union all (step1 union step2)` means, and the docs table states it.

**Major findings:** none, so no new ticket. The two tickets filed by the implementer were read and are sound: `bug-a-rename-misses-a-table-read-by-a-with-recursive-query-of-the-same-name` and `bug-a-recursive-step-with-another-number-of-columns-is-accepted`. The second was not fixed here: it is older than this change and has its own ticket.

**Tripwires:** none recorded. The scope analysis visits the body of a nested recursion twice, so the work doubles with each level of recursion nested in a recursion; no realistic statement nests deep enough for a comment to be useful.

**Tests:** none cut. Each case in the three files pins one row of the rules or one of the faults fixed.

**For the board:** `bug-recursive-cte-announces-base-case-nullability` (backlog) looks fixed already, since `buildRecursiveCTE` repeats the step until the column types settle. The implementer's run of its reproduction agrees. Left for a human to close.

**Runs after the review edits:** all spec files of `packages/quereus` (11,644 passing, 23 pending, none failing), its eslint and test type check, its type check, `docs:check`, and the logic files 13.1, 93.4.5 and 93.4.8 in store mode. Not run: the full `test:store`, the strict modes, `bench:gate`, and the other packages' tests (the implementer ran those last ones; the review changed one error path only).
