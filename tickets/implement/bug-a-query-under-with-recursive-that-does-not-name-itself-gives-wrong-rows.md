---
description: In a `with recursive` clause, a named query that does not refer to itself is still run as a recursion. `except` and `intersect` then act as `union`, `union all` fails at the iteration limit, and a recursion that starts from two lists fails or loses rows.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/sql-select-cte.md
files:
  - packages/quereus/src/planner/building/with.ts   # `isRecursiveCte` 99, `buildCommonTableExpr` 153, `buildRecursiveCTE` 245-342
  - packages/quereus/src/planner/analysis/recursive-cte-shape.ts   # new: which members recurse, and where the body splits
  - packages/quereus/src/planner/building/dml-target.ts   # 57: the same question for a write's target
  - packages/quereus/src/planner/mutation/scope-transform.ts   # `withClauseCteScopes` 562: the same question for a write through a member
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (32)
  - packages/quereus/test/logic/13.1-cte-multiple-recursive.sqllogic
  - packages/quereus/test/logic/93.4-view-mutation.sqllogic
  - docs/sql-select-cte.md
  - docs/vu-operators.md
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: unusual
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

`t1` holds 1 and 2, `t2` holds 2 and 3. The body of `a` in `with recursive a as (…) select * from a`:

| Body | Expected | Today |
|---|---|---|
| `select id from t1 except select id from t2` | 1 | 1, 2, 3 |
| `select id from t1 intersect select id from t2` | 2 | 1, 2, 3 |
| `select id from t1 diff select id from t2` | 1, 3 | 1, 2, 3 |
| `select id from t1 union all select id from t2` | 1, 2, 2, 3 | error: exceeded maximum iteration limit |
| `union` or `union all` whose first query is empty | the rows of the second query | no rows |

The same bodies under plain `with` are right. `recursive` applies to the whole clause, so one recursive member is enough to break an ordinary one beside it.

A recursion that starts from two lists is wrong as well: `select id from t1 union all select id from t2 union all <step>` fails at the iteration limit, and with `union` and an empty first list it returns no rows.

# Why

`isRecursiveCte` asks only whether the keyword is there and the body is a compound. It does not ask whether the body names the member, or which set operator it uses. `buildRecursiveCTE` then takes the first query as the starting rows and everything after it as the repeating step. A chain without parentheses parses as `a op (b op step)`, so `b` becomes a part of the step: it is added again every round, and never read when `a` is empty.

# Expected

A member is recursive when a query after the first one in its compound reads the member's own unqualified name, at any depth. A name that is qualified with a schema, or hidden by a nested `with` that declares the same name, does not count. Any other member is planned as it is under plain `with`.

- The first query is always starting rows. The member's name there means an outer table, view or earlier member, as today.
- The chain is split into its starting queries and its recursive queries, so a recursion may start from several lists: `a union all b union all step`, `a union b union all step`.
- A self-reference joined on with `except`, `intersect` or `diff` is an error, because a recursion only adds rows. Today it runs as a union.
- `a union all b union step` is an error whose text advises parentheses. The `union` covers only `b` and `step`, which one recursion cannot express.
- `limit` and `offset` on the whole body still apply to the whole recursion.

# Direction

Put the two questions, "does this member recurse" and "where does its body split", into one new module, and let all three callers ask it: `buildCommonTableExpr`, `resolveCteTarget` in `dml-target.ts` and `withClauseCteScopes` in `scope-transform.ts`. The runtime does not change.

Raise `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and add this ticket to its history line: the same body over the same rows gives another result, so a maintained table with such a body must be derived again and not adopted. One rise per release is enough for all changes of this kind. The key-value store does not compare the edition when it reopens, so there such a view needs one `refresh materialized view`. Nothing stored changes its form. A stored view that uses one of the two forms that become errors fails when it is read, with the text above.

# Edge cases

- A recursive query with its own `except` or `intersect` inside the step works as today, including a self-reference on the right of `except`, as in `a union b except step`, which parses as `a union (b except step)`. PostgreSQL refuses that one. State it in `docs/sql-select-cte.md`.
- A nested chain in parentheses with its own `with`, `order by`, `limit` or `with schema` is not split. It is evaluated as written in each round.
- A write to a member under `with recursive` gives the same result or the same error as under plain `with`.

Not part of this ticket: the rename code (`schema/rename/table-rename.ts` 706, `column-rename.ts` 1439) also takes every member of a `with recursive` clause as naming itself. A view body `with recursive tasks as (select id from tasks …)` that reads the real table `tasks` is not updated when that table is renamed. Using the new question there is not enough, since a rename to the member's own name could turn a table read into a self-reference. It needs its own ticket.

Three tickets on the board are about a real recursion and stay their own:

- `bug-recursive-leg-nested-with-freezes-working-table`: a step that reads the member inside a nested `with` is still a recursion here, and still fails as that ticket describes.
- `bug-recursive-cte-announces-base-case-nullability`: it changes the same function, `buildRecursiveCTE`. With this change the base case is the whole chain of starting queries, so the column types come from all of them. What the step adds to them is still that ticket's.
- `bug-a-recursive-step-prices-its-working-table-at-a-default-size`: not affected.

# Tests

- `13.1-cte-multiple-recursive.sqllogic`: every row of the table; two starting queries, with the empty one in each position; two recursive queries; a name hidden by a nested `with`; mixed operators; both errors.
- `93.4-view-mutation.sqllogic`: a write to a `union` member under `with recursive` answers as under plain `with`.
