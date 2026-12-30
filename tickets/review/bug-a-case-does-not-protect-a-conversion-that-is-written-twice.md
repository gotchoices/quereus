---
description: A `case` or an earlier `where` condition now keeps protecting a conversion when the same conversion is written twice in the query. Before, the query failed on a row that the condition was written to keep away from it.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/planner/rules/cache/rule-scalar-cse.ts   # rewritten; start at the header comment, then ruleScalarCSE and shareBelow at the bottom
  - packages/quereus/src/planner/rules/predicate/rule-filter-conjunct-ordering.ts   # the NOTE only
  - packages/quereus/src/planner/rules/predicate/rule-predicate-pushdown.ts   # unchanged; canPushBelowProject is what pushdownBypassesGuard mirrors
  - docs/optimizer-rules.md   # the ruleScalarCSE entry
  - docs/optimizer-costing.md   # the paragraph before "Module cost profile"
  - packages/quereus/test/logic/86-scalar-cse.sqllogic
  - packages/quereus/test/optimizer/scalar-cse.spec.ts
repro: verified
severity: wrong-result (a correct query fails)
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What was wrong

`rule-scalar-cse` finds an expression that occurs more than once in a chain of project, sort and filter, computes it once in an added project, and reads the result everywhere else. It collected from every branch of a `case`, and it always put the added project at the bottom of the chain. So `integer(v)` ran for rows whose `case` took another branch and for rows the filter rejects, and `integer('abc')` raises an error.

# What it does now

Sharing an expression never evaluates it for a row for which the query as written would not.

- The chain is walked from the bottom up. An expression is computed directly below an operator only if that operator evaluates it for every row it reads (`alwaysEvaluates`, `alwaysEvaluatedOperands`) and it occurs at least twice in that operator and those above it.
- Always evaluated: every expression of a project or sort, and the first condition of a filter. Inside an expression: the base and first `when` of a `case`, the left operand of `and` / `or`, and all operands of anything else.
- The occurrence that is computed is always one of the always-evaluated ones.
- An expression that fails this at the filter can still be shared above it.
- The rule does not share below a filter when a later condition reads no shared column, because `rule-predicate-pushdown` would move that condition ahead of the one that guards it (`pushdownBypassesGuard`). A comparison of a column with a constant is exempt, since it cannot fail.
- The operators keep their order, and each is rebuilt with its own `withChildren`.

`docs/optimizer-costing.md` and the NOTE in `rule-filter-conjunct-ordering.ts` no longer say that no scalar expression raises an error. Both now say that `where` promises no evaluation order and that `case` is the way to guard a conversion.

# Tests added

In `86-scalar-cse.sqllogic`, on a table where `integer(v)` fails for one row:

- both queries of the bug report: the branches of two `case`s; twice in the select list over a filter
- the conversion in the first `when`; in a later `when`; in `else`
- on the right of `and`, and of `or`, with a subquery there (without one, both operands are evaluated anyway)
- in a sort key above a filter
- in the second condition of a `where` and in the select list
- a guard that reads a shared column, followed by a conversion; and the same guard written as `not (… or …)`, which pushdown splits into two conditions

In `scalar-cse.spec.ts`, with a function that records its arguments:

- called once per row where it is always evaluated (sharing still works)
- not called for a row the filter rejects *
- not called for a row whose `case` takes another branch *
- not called ahead of a guard that reads another shared column *
- still shared when the later condition is `kind = 'n'`

The three marked * and the logic file were run against the old rule and fail there. The old rule stops at the first new query of the logic file, so the later queries in it were not each seen to fail.

# Validation

- `packages/quereus`: all spec files pass, run in parallel shards instead of through `yarn test` (same files, without `--bail`), with `performance-sentinels.spec.ts` on its own.
- All other packages' tests pass against a fresh `tsc -b` build. `yarn lint` for `packages/quereus` passes; after the last test edit, eslint on the changed files and the test type check were run again and pass.
- Not run: `yarn test:store`, and the app bundles (`build:ui`, `build:vscode`, `build:web`).

The ticket asked how many plans lose a shared column. Across the logic suite without `86-scalar-cse.sqllogic`, counted from the rule's debug log, the old rule shared 32 expressions and the new one shares 32: 13 below a filter, 8 below a sort, 11 below a project. The new rule never refused there because of pushdown.

# Worth a look in review

- `alwaysEvaluatedOperands` lists by hand which operators skip an operand. An emitter that starts to skip one has to be added there; only a comment says so.
- `pushdownBypassesGuard` repeats what `canPushBelowProject` decides. If pushdown learns to move more, this check has to follow.
- `x is null`, `x in (1, 2)` and `between` as a later condition count as able to fail, so the rule does not share below such a filter. This costs time only. A NOTE at the site says so.
- `and` / `or` without a subquery evaluate both operands, but only the left one counts. Also time only, also a NOTE.
- A parameter counts as a constant that cannot fail. An unbound parameter does raise an error when it is read; that was treated as an error of the whole statement.
- `collectChain` now follows any number of filters and sorts. Before, it took at most one of each.

# Not covered, as the original ticket decided

- `rule-filter-conjunct-ordering` can still move a later condition of a `where` ahead of the one that guards it, by cost or by statistics. This is now documented.
- A filter over a derived table (`from (select … ) q where …`) can be pushed ahead of a condition inside it.
- A subquery inside a `case` branch that `rule-scalar-agg-decorrelation` turns into a join was not traced.
