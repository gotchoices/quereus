description: A recursive query (`with recursive`) reports each of its columns as never empty whenever the starting rows have no empty values, even when the repeating step produces empty values. Anything that trusts that report (result column types, table-shape checks) is told something false.
architecture: docs/types-inference.md
files: packages/quereus/src/planner/nodes/recursive-cte-node.ts, packages/quereus/src/planner/building/with.ts
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: A sound fix needs the recursive step's types to reach a fixed point (a column can become nullable only after another one does), which may mean rebuilding the recursive step or giving up NOT NULL on every recursive-CTE column; few real queries feed NULL back into a recursion.
----
`RecursiveCTENode.buildAttributes` (and so `buildType`) copies each column's type from the base case only. The recursive case's types are never consulted, so a recursive step that yields NULL in a column the base case keeps NOT NULL is announced NOT NULL.

Reproduction, measured against the built engine on 2026-12-01:

```sql
with recursive r(c) as (select 1 union all select null from r where c is not null) select c from r;
-- getColumnDefs(): c nullable = false; rows: [{c:1},{c:null}]
```

The same happens when the base case's column is NOT NULL because of a declared constraint or, since `filter-narrows-is-not-null-column-type`, because of a `where c is not null` in the base case. Under `QUEREUS_REPR_STRICT=1` the egress check (`assertAnnouncedNonNull`, `core/statement.ts`) would reject the statement's second row, but no test exercises this shape.

Expected: a recursive CTE column is announced NOT NULL only when every row the recursion can produce is non-NULL in it. Merging base and recursive nullability once is not enough: the recursive case's column types were computed against the CTE reference typed from the base case, so a column that copies another column (`select b, null from r`) only shows NULL after a second step. A fixed point over the recursive case, or announcing every column nullable unless the recursive case provably preserves it, are both sound.

Add the reproduction above as a sqllogic case run under the repr-strict lane.
