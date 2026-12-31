description: A table that forbids duplicate values accepts them once someone creates a sorted materialized view that reads the table through a filtering view or subquery. The engine then looks for duplicates only among the rows the materialized view holds.
architecture: docs/mv-constraints.md#explicit-covering-structures-the-coverage-prover
files:
  - packages/quereus/src/planner/analysis/coverage-prover.ts   # `proveCoverage` (290): `bodyWhere` and `bodyOrderByColumns` are read from the body's own AST; `walkToConstrainedBase` passes through any Filter
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts   # `linkCoveredUniqueConstraints`, the only caller of `proveCoverage`
  - packages/quereus/src/planner/analysis/query-rewrite-matcher.ts   # `bodyReadsTableDirectly`: the check that closed the same hole for query rewriting
  - packages/quereus/test/covering-structure.spec.ts
difficulty: medium
repro: verified
severity: corruption
likelihood: unusual
----

# Reproduction

Run on the tree of 2026-12-31, memory tables:

```sql
create table t (id integer primary key, x integer not null, j integer not null, unique (x));
create view pos as select id, x, j from t where j > 1;
insert into t values (1, 10, 0), (2, 20, 5);
create materialized view m as select x, id from pos order by x;
insert into t values (3, 10, 0);
-- expected: UNIQUE constraint failed: t (x)
-- today: accepted, and t holds x = 10 twice
```

| Body of `m` | Linked to `unique (x)` | Duplicate |
|---|---|---|
| `select x, id from t order by x` | yes | refused |
| `select x, id from t where j > 1 order by x` | no | refused |
| `select x, id from pos order by x` | yes | **accepted** |
| `select x, id from (select * from t where j > 1) s order by x` | yes | **accepted** |

A `with` clause in place of the subquery could not be tried in this form: the materialized view was refused for having no provable key.

# Why

A materialized view may stand in for the index of a UNIQUE constraint (a "covering" view) when it holds every row the constraint governs. `proveCoverage` establishes that from two sources. It walks the optimized plan down to the table and steps over every filter on the way, because it means to compare the filter separately. It then takes that filter from the `where` of the body as written (`bodyAst.where`). A filter inside a plain view or a FROM subquery is in the plan but not in that `where`, so it is stepped over and never compared.

The body's `order by` and `where` are also matched to the table's columns by name. A view or subquery that renames columns can therefore be misread too. This was not tried.

# Expected

A materialized view enforces a UNIQUE constraint only when it holds every row the constraint governs, whatever layers its body reads the table through. Declining is always safe: the constraint then keeps its own index.

# Notes

- `TableDerivation.sourceViews` lists the plain views a body reads, but a FROM subquery is not in it. The query rewriter had the same hole and now requires that the FROM is the table itself, with no plain view and no `with` clause. Here the body may also be a join, so that check does not carry over as it stands.
- A database that already has such a view may hold duplicates. Whether they are reported when the fix is installed is part of this ticket.
