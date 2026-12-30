---
description: In a filter such as `where (not not a) = 1`, the planner removes the two `not`s and compares `a` itself with 1. A row where `a` is 5 should match, because `not not 5` is true, but it is left out.
files:
  - packages/quereus/src/planner/analysis/predicate-normalizer.ts   # `normalize` (the BinaryOp and Between arms recurse into operands), `pushNotDown` (its first arm turns `not not x` into `x`)
  - packages/quereus/src/planner/rules/join/rule-quickpick-enumeration.ts   # `extractJoinGraph` avoids the normalizer because of this; its comment says so
difficulty: easy
repro: verified
severity: wrong-result
likelihood: contrived
tradeoffs: Hardly anybody writes a double `not` inside a comparison by hand, so only generated SQL is likely to meet it.
---

# What happens

`create table p (id integer primary key, a integer)` with the rows (1, 5) and (2, 1). Run on the working tree of 2026-12-29:

| Query | Returned | Expected |
|---|---|---|
| `select id, (not not a) = 1 as z from p` | true for both rows | the same |
| `select id from p where (not not a) = 1` | 2 | 1, 2 |
| `select id from p where (not not a) between 1 and 1` | 2 | 1, 2 |

A join does it too, depending on the join algorithm. With `q (id, r)` holding (1, 1) and (2, 1), `on (not not p.a) = q.r` is right, and `on p.id = q.id and (not not p.a) = q.r` loses the row with id 1.

# Why

`not not x` and `x` agree on whether a filter lets the row pass, but they are not the same value: the first is true or false, the second is whatever `x` holds. `normalize` makes the replacement wherever it finds the two `not`s. Directly under a filter, an `and`, an `or` or a `not`, only truth counts and it is sound. As an operand of a comparison, of arithmetic or of `between`, the value counts and it is not.

# Expected

The normalizer removes a double `not` only where nothing but truth counts. The other rewrites it makes (a flipped comparison, `not` moved inside `and` / `or`, an `or` of equalities turned into `in`) give the same value as before and may stay in both places.
