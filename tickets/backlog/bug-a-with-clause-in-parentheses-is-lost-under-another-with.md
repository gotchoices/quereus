---
description: When a `with` is followed by a whole query in parentheses that has its own `with`, the inner one is thrown away. The query then fails, or reads the outer definition of the same name and returns wrong rows without an error.
architecture: docs/sql-select-cte.md
files:
  - packages/quereus/src/parser/parser.ts   # `parseQueryExpr`: `stmt.withClause = innerWith`; `statement`: the same step after its switch
repro: verified
severity: wrong-result
likelihood: contrived
difficulty: easy
tradeoffs: Nobody has reported it, and hand-written SQL rarely nests two `with` clauses this way; it is mostly a risk for generated SQL.
---

# Reproduction

| Query | Expected | Today |
|---|---|---|
| `with t as (select 5 as id) (with t as (select 6 as id) select id from t)` | 6 | 5 |
| `with t as (select 5 as id) (with u as (select 6 as id) select id from u)` | 6 | `Table 'u' not found` |

Only the main query of the outer `with` is affected. The same parenthesized query gives 6 as a subquery in `from` and as either part of a `union all`.

# Why

A statement has one place for its `with` clause. The parser reads the outer clause, then the parenthesized query, and gets that query's own statement back, because parentheses around a single query add nothing to the tree. It then puts the outer clause on that statement, over the inner one.

A set operation whose parenthesized **left** part has its own `with` is right: `parseCompoundTail` wraps such a part as `select * from (<part>) as values_N`, and the outer clause goes on the wrapper.

# Expected

The inner definitions hide outer ones of the same name, and the inner query can still read the outer ones that it does not hide.
