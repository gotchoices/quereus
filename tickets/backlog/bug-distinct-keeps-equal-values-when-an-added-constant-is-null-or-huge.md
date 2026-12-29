---
description: When a query adds or subtracts a constant that is NULL, or so large that the column's own value is lost in rounding, every row gets the same result, but `distinct` over that result keeps all the copies. The optimizer assumes that adding a constant always keeps different values different.
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/nodes/scalar.ts   # `BinaryOpNode.isInjectiveIn` (line 429)
  - packages/quereus/src/planner/util/key-utils.ts   # `deriveProjectionColumnMap`, which turns the claim into a key
  - packages/quereus/test/optimizer/keys-propagation.spec.ts
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION`
repro: verified
severity: wrong-result
likelihood: contrived
tradeoffs: It takes a NULL constant with a declared number type, or numbers near the limit of floating point, and a fix that is too strict makes `distinct` over `id + 1` do needless work in every ordinary query.
difficulty: easy
---

Split off from `bug-a-filter-on-a-column-computed-from-another-loses-rows`, which named it under "Not covered".

# Reproduction

Run on the source after that ticket, in memory:

```sql
create table up (id integer primary key);
insert into up values (1), (2), (3);
create table big (v real primary key);
insert into big values (1.0), (2.0), (3.0);
```

| Query | Expected | Today |
|---|---|---|
| `select distinct id + cast(null as integer) as z from up` | one NULL | three NULLs |
| `select distinct v + 1e300 as z from big` | 1e300 once | 1e300 three times |
| `select distinct id - :n as z from up`, `:n` bound to 1e300 | -1e300 once | -1e300 three times |
| `select count(*) from (select distinct v + 1e300 as z from big)` | 1 | 3 |

Right today: `id + null` and `id + :n` with `:n` bound to NULL (the operand has no number type, so no claim is made), and `group by z` over the same subquery.

# Why

`BinaryOpNode.isInjectiveIn` says that `x + c`, `x - c` and `c - x` give a different result for each different `x` whenever both operands have a number type. `deriveProjectionColumnMap` then takes a key on `x` for a key on the result, and `distinct` is left out as unnecessary. The claim is false when `c` is NULL, and when the sum rounds to the same floating-point number for two values of `x`.

A join that relies on such a key could be wrong in the same way. That was not tried.

# Expected

The claim is made only where it holds. A key on `x` stays a key on `x + 1` and `-x` in the ordinary case, a whole-number column with a small whole-number constant.

A query can return other rows after the fix, so the rule in `docs/releasing.md` § The semantics edition applies.
