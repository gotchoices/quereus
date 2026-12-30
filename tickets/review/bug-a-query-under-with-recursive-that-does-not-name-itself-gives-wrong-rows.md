---
description: In a `with recursive` clause, a named query that does not refer to itself was still run as a recursion and gave wrong rows. It is now planned as an ordinary one, and a real recursion may start from several lists.
architecture: docs/sql-select-cte.md
files:
  - packages/quereus/src/planner/analysis/recursive-cte-shape.ts   # new: `isRecursiveCte`, `splitRecursiveCte`
  - packages/quereus/src/planner/building/with.ts   # `buildCommonTableExpr`, `buildRecursiveCTE`, `buildRecursiveCase`
  - packages/quereus/src/planner/building/dml-target.ts   # `resolveCteTarget`: import and comment only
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

# What changed

`recursive-cte-shape.ts` answers two questions from the syntax tree: does a member recurse (a query after the first one of its compound reads its own unqualified name, not hidden by a nested `with`), and which queries of its body start the recursion and which repeat. The three callers named in the ticket use it. The rules for users are in docs/sql-select-cte.md § 3.7.2.

- A member that does not recurse goes down the ordinary path, with every set operator.
- Starting queries are joined into one base case and recursive queries into one step, each by the body's first operator.
- Two forms are now errors: a self-reference to the right of `except` / `intersect` / `diff`, and a `union` below a `union all` that covers a starting and a recursive query both.
- `BUILTIN_SEMANTICS_EDITION` was 2 already and is 1 in v6.4.0, so only the ticket name was added to its history line.

# Beyond the ticket's text

Three faults at the same sites, each giving wrong rows, are fixed too. Please check that you agree.

1. **The body's own `with` and `with schema` now cover the step.** Before, only the starting query saw them. A step that named a member of the body's `with` read a table of that name, or failed.
2. **A step's own `with` resolves the recursion's name.** `a union all (with s as (select … from r) select … from s)` read a table `r`, or failed with "table not found". It still may meet `bug-recursive-leg-nested-with-freezes-working-table`; the shape in the test does not.
3. **Write-through analysis, first query of a recursion.** `withClauseCteScopes` gave the member's name its own meaning in the whole body. A write through a view, with a nested recursion whose first query reads the table of the member's name, then changed every row.

# A choice to check

`a union all step1 union step2`, with both later queries recursive, is accepted as before: the pair is one step, and its `union` removes duplicates within a round only. The ticket names only the mix of a starting and a recursive query as an error. The table in docs/sql-select-cte.md states it.

# Tests

| File | What it verifies |
|---|---|
| `13.1-cte-multiple-recursive` | Each row of the ticket's table; an ordinary member beside a recursive one; the name in the first query, with a schema, and hidden by a nested `with`; a nested member of the same name whose first query reads the outer one; two starting queries with the empty one in each position; two recursive queries; `union` before `union all`; `limit` / `offset` over the whole recursion; a nested chain with its own `limit`; `except` in the step; items 1 and 2 above; both errors, and the parenthesized form that the second one advises |
| `93.4.8-view-mutation-cte-and-subquery-target` | A `union` member with membership flags is written under `with recursive`; one without them gets the ordinary set-operation refusal. The ticket named 93.4, but the tests for a CTE as write target are in 93.4.8 |
| `93.4.5-view-mutation-subquery-scope` | A member that does not recurse reads the table of its own name (fails when `withClauseCteScopes` asks the old question), and item 3 |

Not kept as tests: a throwaway script compared 495 bodies without a self-reference under `with` and `with recursive`, and 204 recursions of two or three queries joined by `union` / `union all` with a naive evaluation written in the script. No difference.

Runs: all spec files of `packages/quereus` in four parallel shards (11,644 passing, 23 pending), eslint and the test type check, the test scripts of every other package after a build, `docs:check`. The affected logic files also ran in store mode and with `--repr-strict`. After that, a type was given a name in `scope-transform.ts`; type check, eslint and the CTE and view-mutation logic files were run again. Not run: the full `test:store`, the other strict modes, `bench:gate`.

# Known gaps

- Membership flags (`union exists left as f …`) on an operator that joins a recursion are dropped without a message, as before.
- `queryReadsTarget` in `dml-target.ts` is a similar scan for a name, left as it is: it does not enter `with` bodies or nested writes, and the new one does.
- Filed: `bug-a-rename-misses-a-table-read-by-a-with-recursive-query-of-the-same-name` (the rename fault the ticket set aside, reproduced) and `bug-a-recursive-step-with-another-number-of-columns-is-accepted` (found here, older than this change).
- `backlog/bug-recursive-cte-announces-base-case-nullability` looks fixed already: its reproduction reports the column as nullable. The ticket was not touched.
