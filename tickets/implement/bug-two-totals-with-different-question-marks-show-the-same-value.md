---
description: Two totals in one query that differ only in which `?` they use are treated as one, so both columns show the first total. The same happens between a `having`, an `order by` or a grouping expression and the select list. There is no error.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/emit/ast-stringify.ts   # `expressionToIdentityString` (544) writes every `?` the same way
  - packages/quereus/src/planner/building/function-call.ts   # match of a repeated aggregate (57-60)
  - packages/quereus/src/planner/building/select-projections.ts   # the same for an aggregate inside an expression (112-119)
  - packages/quereus/src/planner/building/select-aggregates.ts   # grouping keys and `having` (301, 394, 565, 837, 1071, 1500-1508, 1603)
  - packages/quereus/src/parser/parser.ts   # line 1948: each `?` already has its own index
  - packages/quereus/test/logic/07.3-group-by-extras.sqllogic
  - packages/quereus/test/emit/ast-stringify.spec.ts
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: common
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table orders (id integer primary key, kind text, amount integer);
insert into orders values (1, 'in', 1), (2, 'out', 2);

select coalesce(sum(case when kind = ? then amount end), 0) as a,
       coalesce(sum(case when kind = ? then amount end), 0) as b
  from orders;
```

With the values `['in', 'out']` this returns `a = 1, b = 1`. It should return `a = 1, b = 2`. Written with literals or named parameters it is right.

Other places with the same fault:

- `select sum(amount * ?) … having sum(amount * ?) > 10` tests the total of the select list, with the first value.
- `… order by sum(amount * ?)` sorts by the total of the select list.
- `select amount % ?, count(*) … group by amount % ?` shows the grouping expression in place of the selected one, so the first value is never used.
- `sum(sum(amount * ?)) over (…)` beside `sum(amount * ?)`.

# Why

The planner recognizes a repeated aggregate or grouping expression by its text, `expressionToIdentityString`. That text writes every positional parameter as `?`. The syntax tree does tell them apart, since the parser numbers them in order. A second aggregate with the same text is dropped, and its place reads the first one's result.

# Expected

Two expressions count as the same only when they give the same value. Two different `?` may hold different values, so they are different.

# Direction

- `expressionToIdentityString` adds the indexes of the positional parameters it contains, in the order of the text: `sum(amount * ?) [2]`. Collect them with `traverseAst`, which also reaches a `?` inside a subquery. Add nothing when there is none, so other expressions keep their text and only those with a `?` cost a second walk.
- `expressionToString` stays as it is. It writes the SQL that is stored, shown and used for column names, and there a `?` has to stay a `?`.
- Every place that matches repeated aggregates and grouping keys uses this one function, so no caller changes.
- A named parameter used twice is still one expression, because its name is in the text.

# What else changes

Some queries that ran are now refused:

- `select amount % ?, count(*) from orders group by amount % ?` fails with the usual message that `amount` must appear in the `group by` clause, **also when both values are equal**. While planning, the values are not known to be equal. Until now the value of the select list was ignored without a word. Write `group by 1`, or use a named parameter.
- A window specification that names an aggregate with another `?` than the select list does fails with the existing message that the same aggregate must be in the select list.

Put both in the release note, with the two ways to write it. `docs/sql-select.md` (§ 3.3 and § 3.4) should say when two expressions count as the same.

Comparing the bound values instead was considered: the plan is built once and run with other values, so it would have to be built again whenever two values become equal or stop being equal.

# What does not change

No stored text, storage format or message. The text of `expressionToIdentityString` lives only while a statement is planned. A materialized view is filled from its stored text without bound values, so none is affected and `BUILTIN_SEMANTICS_EDITION` need not rise.

# Not covered

`docs/sql-select.md` lists `?1` as a parameter form, which the parser does not have.

# Tests

- `07.3-group-by-extras.sqllogic`: the query above (fails today); the same without `coalesce`; `having`; `order by`; three totals of which the first and third use the same named parameter; a `?` inside a subquery of the aggregate's argument; `group by 1` with a `?` in the first column; the refused grouping with its message; the refused window specification.
- `ast-stringify.spec.ts`: two expressions that differ only in the parameter index have different identity texts and the same `expressionToString`; an expression without `?` has the same identity text as before.
