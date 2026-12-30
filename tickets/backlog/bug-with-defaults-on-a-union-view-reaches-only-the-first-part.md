---
description: A view over a `union` can end with `with defaults (…)` to fill columns that an insert leaves out. Only inserts into the first part of the union get those values. Inserts into the other parts store NULL instead, with no error.
architecture: docs/sql-views.md
files:
  - packages/quereus/src/planner/mutation/set-op.ts   # `leftBranchSelect` keeps `defaults`; `rightOperandWithClause`, `buildBranch`, `flaglessShape` never pass it on
  - packages/quereus/src/parser/parser.ts   # `selectStatement`: the clause goes on the SELECT that has the `compound`; `hasCompoundWideClause` leaves it out
  - packages/quereus/src/emit/ast-stringify.ts   # writes the clause after the last part
  - packages/quereus/test/logic/93.6-set-op-flagless-write.sqllogic
repro: verified
severity: wrong-result
likelihood: unusual
difficulty: medium
tradeoffs: It needs a rule for a default whose column only some parts have, and views over a union that also declare defaults are rare; writing the clause inside a parenthesized right part works today.
---

# Reproduction

`a` and `b` both have the columns `id`, `x` and a nullable `y`.

```sql
create view v as select id, x, 'a' as src from a union all select id, x, 'b' as src from b with defaults (y = 7);
insert into v (id, x, src) values (50, 1, 'a'), (51, 1, 'b');
-- a: (50, 1, 7)      as expected
-- b: (51, 1, NULL)   expected 7
```

The same happens with membership columns: `insert into v (id, x, l, r) values (50, 1, true, true)` gives 7 in `a` and NULL in `b`.

# Why

`docs/sql-views.md` says that the clause binds to the whole query expression. The parser puts it on the statement that carries the compound, which is also the first part. A write splits that statement into its parts: the first keeps the clause and the others do not get it. The compound's `with schema` and `with` have the same shape and are handed on explicitly (`withDeclaredPath`, `rightOperandWithClause`).

# Expected

- A clause after the last part, without parentheses, applies to an insert into any part.
- A clause inside a part's parentheses applies to that part only. On the right this works today. On the left it works only because of this fault: `(select … with defaults (y = 7)) union all …` also puts the clause on the whole compound, and the saved text of the view already shows it after the last part. Once the clause reaches every part, the left form must stay inside its part, as `limit` and `with` do (`hasCompoundWideClause`).
- A rule is needed for a default whose column some parts do not have. For a single table a name that matches no column is refused at write time.
