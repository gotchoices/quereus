----
description: A uniqueness rule on an application-facing table that joins two storage tables is refused when the schema is applied, although the storage tables already guarantee it. This happens when a column of the storage key may be empty, or when the second table is optional in the join.
architecture: docs/lens-constraints.md#current-limitations
files:
  - packages/quereus/src/schema/lens-unridable-rules.ts   # `joinGuaranteesKey`: the proof that fails, with a `NOTE:`
  - packages/quereus/src/planner/nodes/reference.ts   # where a table's uniqueness facts enter a plan
  - packages/quereus/src/planner/analysis/partial-unique-extraction.ts   # `extractPartialUniqueGuardedFds` skips a `unique` without a predicate
  - packages/quereus/test/lens-prover.spec.ts   # "accepts a key the join already keeps unique, and refuses the same key where it does not"
repro: verified
severity: edge-case
likelihood: unusual
tradeoffs: The author can remove the redundant rule, because the storage tables enforce it anyway; the fix adds uniqueness facts that every query plan sees, which is a wide change for a narrow case.
----

# What happens

`apply schema` refuses a `unique` over columns of two storage tables, because no single write could check it (`lens.unrealizable-constraint`). It makes an exception when the join itself keeps the key unique: `joinGuaranteesKey` plans the body with every source column in the output and asks the planner whether the key is unique. In two cases the key is unique and the planner cannot say so.

```sql
declare schema y {
  table core (id integer primary key, placed integer null)
  table line (pk integer primary key, oid integer, n integer null, unique (oid, n))
}
declare logical schema x { table orders (pk integer primary key, id integer, n integer null, unique (id, n)) }
declare lens for x over y { view orders as select l.pk, c.id, l.n from y.core c join y.line l on l.oid = c.id }
apply schema x   -- refused
```

1. **Nullable storage key**, as above. Two rows with the same `id` and the same non-null `n` would break `line`'s own `unique (oid, n)`, and a `unique` does not compare rows with a NULL. With `n` declared not null the same schema is accepted.
2. **Optional side of an outer join**: the same body with `left join`, also when `n` is not null.

Both were run on 2026-12-29. Before `bug-a-lens-rule-that-no-write-can-check-is-accepted-and-ignored` these schemas deployed.

# What was already tried

Asking the question only over rows whose key columns are not null (adding `n is not null` to the planned body) is correct for a `unique`, but proves neither case today:

- a table's `unique` over a nullable column gives the plan no uniqueness fact at all, not even one conditional on the column being non-null. A partial unique index does give such a conditional fact, which a matching filter turns on;
- a `left join` below a filter that rejects the null-extended rows is not planned as an inner join, so the plan does not learn that the join columns are equal.

A primary key treats two NULLs as equal, so the added filter is not valid for one.

# Expected

A key that the storage tables and the join already keep unique deploys, and a key that they do not keep unique is still refused. The refusal test in `lens-prover.spec.ts` (a `line` table without the storage key) must still hold with a nullable column and with a `left join`.
