---
description: A `case` does not stop a subquery in one of its branches from being computed for rows that take another branch. A query fails on data the `case` was written to keep away from the subquery.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/planner/rules/subquery/rule-scalar-agg-decorrelation.ts   # collectCandidates
  - packages/quereus/src/planner/rules/subquery/rule-subquery-decorrelation.ts   # collectProjectionCandidates
  - packages/quereus/src/planner/rules/join/rule-fanout-lookup-join.ts   # collects subqueries the same way
  - packages/quereus/src/planner/analysis/scalar-subqueries.ts   # collectScalarSubqueries, shared by the first and the third
  - packages/quereus/src/planner/rules/cache/rule-scalar-cse.ts   # alwaysEvaluatedOperands already answers "which operands always run"
  - docs/optimizer-costing.md   # the sentence that names this gap, before "Module cost profile"
repro: verified for the two decorrelation rules (run on 2026-12-30); static for rule-fanout-lookup-join — confirm with a one-row lookup inside a `case` branch
severity: wrong-result
likelihood: unusual
tradeoffs: The simple fix gives up the one-pass join for every subquery inside a `case` branch, so such queries run the subquery once per row again, and most of them contain nothing that can fail.
difficulty: medium
---

# Reproduction

```sql
create table items (id integer primary key, kind text, v text);
insert into items values (1, 'n', '12'), (2, 't', 'abc'), (3, 'n', '7');
create table x (iid integer, n integer, v text, primary key (iid, n));
insert into x values (1, 1, '5'), (2, 1, 'abc'), (3, 1, '6');

select id, case when kind = 'n' then (select sum(integer(x.v)) from x where x.iid = items.id) end as r from items;
```

Expected: `5`, `null`, `6`. Actual: `Cannot convert to INTEGER: Cannot convert 'abc' to INTEGER`. The only row of `x` that cannot be converted belongs to item 2, which does not take the branch.

Each of these fails too, and each works when the named optimizer rule is disabled:

| Where the subquery stands | Rule |
|---|---|
| `case` branch in the select list | `scalar-agg-decorrelation` |
| right of `and` in the select list (`kind = 'n' and (select …) > 5`) | `scalar-agg-decorrelation` |
| `case` branch in `where` | `scalar-agg-decorrelation-filter` |
| `case` branch in `order by` | `scalar-agg-decorrelation-sort` |
| `exists (…)` in a `case` branch in the select list | `exists-in-select-decorrelation` |

# Cause

The rules turn a subquery that depends on the current row into a join, which computes it for all rows in one pass. They collect subqueries from every operand of an expression, also from operands that the expression evaluates only for some rows.

# Expected

The rule that `rule-scalar-cse` now follows should hold for every rule that moves a computation out of an expression: it is never evaluated for a row for which the query as written would not evaluate it. `alwaysEvaluatedOperands` in `rule-scalar-cse.ts` states which operands always run; it should have one definition that all these rules use.

To be decided when this is planned: refuse every subquery in a conditional operand, or only one whose body can raise an error. The second keeps the fast plan for ordinary queries, but needs a "may raise" fact about functions that does not exist today. `feat-decorrelation-cost-model` will gate the same rules by cost.
