---
description: Two totals in one query that differ only in which `?` they use were treated as one, so both columns showed the first total. Each `?` now counts as different, in the select list and in `having`, `order by`, grouping expressions and window specifications.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/emit/ast-stringify.ts   # `expressionToIdentityString`, `positionalParameterIndexes`
  - packages/quereus/src/planner/building/function-call.ts   # comment only
  - packages/quereus/src/planner/building/select-aggregates.ts   # comment only
  - packages/quereus/test/logic/07.3-group-by-extras.sqllogic
  - packages/quereus/test/emit/ast-stringify.spec.ts
  - docs/sql-select.md   # § 3.3 and § 3.4
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

# What changed

`expressionToIdentityString`, the text the planner uses to recognise a repeated aggregate or grouping expression, now ends with the parser-assigned indexes of the positional parameters it contains: `sum(amount * ?) [2]`. They are collected with `traverseAst`, which also enters subquery bodies. The second walk runs only when the text contains a `?`. No caller changed.

`expressionToString` is unchanged, so stored SQL, messages and column names still show a plain `?`. Values already bind by the same parser index (`planner/scopes/param.ts`), and the optimizer's own fingerprint (`planner/analysis/expression-fingerprint.ts`) already told parameters apart.

Two aggregates that differ only in their `?` still share one rendered name, which is marked ambiguous in the aggregate output scope. Nothing looks an aggregate up by that name; the existing `NOTE:` at that site in `select-aggregates.ts` now mentions this case.

# Queries that are now refused

- `select amount % ?, count(*) … group by amount % ?`, also when both values are equal. A grouping expression repeated with another `?` in `having` or `order by` is refused too; `having` has its own message ("HAVING references non-grouped column").
- A window specification that repeats a select-list aggregate with another `?`.

The ways to write them (`group by 1`, or one named parameter) are in `docs/sql-select.md` and in `.release-notes.pending.md`. The latter is gitignored, so it does not appear in the diff.

# Tests

`07.3-group-by-extras.sqllogic`, last section:

- two totals inside `coalesce`, and the same without it: each uses its own value
- `having` and `order by`: each computes its own total rather than reading the select list's
- three totals of which the first and third share a named parameter
- a `?` inside a subquery of the aggregate's argument
- `group by 1` with a `?` in the first column: accepted
- the refused grouping and the refused window specification, with their messages; the named form of the window specification runs

`ast-stringify.spec.ts`:

- expressions that differ only in the parameter index have different identity texts and the same `expressionToString`, also inside a subquery
- a named parameter, and a `'?'` literal, add nothing to the identity text

# Known gap

The source ticket also listed `sum(sum(amount * ?)) over (…)`. The engine refuses every aggregate as a window function's argument, with named parameters too, so that form never gave a wrong value and has no test.

## Review findings

**Checked**

- The walk that collects the indexes, against every expression node that can hold a parameter: function arguments, `case`, `in`, `between`, `exists`, subqueries (CTEs, joins, `limit`/`offset`, compounds) and window definitions. All are visited.
- Every caller of `expressionToIdentityString`, and the other place that groups by text: window specifications (`groupWindowFunctionsBySpec`) use a JSON key that already contains the parameter index.
- By running queries: two `?` in window ordering, window arguments, a second aggregate argument (`group_concat(k, ?)`), correlated subqueries, `union all`, `select distinct … order by`, and `group by 1, a % ?`. All gave the right values.
- The extra hidden aggregate that `having` or `order by` now adds has the same rendered name as the select-list one. Inside a derived table, a CTE and a scalar subquery this causes no name clash and no extra column.
- The new tests: each covers a distinct clause or a refusal, so none was cut. None was added, because no defect in the behaviour was found.

**Fixed here (minor)**

- The comment on `findMatchingAggregate` (`function-call.ts`) said grouping keys are matched with the case-sensitive `expressionToString`. They use `expressionToIdentityString`; the comment now says so.
- The extended `NOTE:` in `select-aggregates.ts` was re-wrapped.
- `docs/sql-select.md` listed the parameter forms `?1` and `@name`, both of which the parser rejects. It now lists `?`, `:1`/`$1`, `:name` and `$name`, matching `docs/usage.md`.

**Added to an existing ticket:** two identical unaliased totals in a derived table (`select * from (select sum(a), sum(a) from t)`) fail with "already exists in the same scope". It happens without parameters too, so this change did not cause it. Recorded as a further case in `bug-a-repeated-column-name-or-a-semicolon-in-a-name-breaks-queries` (backlog). No new ticket was filed.

**Tripwires:** none new. The existing `NOTE:` about ambiguous rendered names in `createAggregateOutputScope` covers the only conditional concern.

**Validation:** `@quereus/quereus` tests (11586 passing, 23 pending), lint and `docs:check` pass. The store-mode and strict-mode suites were not run in this pass; its code edits are comments only.
