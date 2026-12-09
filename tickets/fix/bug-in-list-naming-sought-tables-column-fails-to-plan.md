---
description: A query whose IN list names another column of the same table, such as "where x in (t, 'junk')", fails with an internal planner error whenever the filtered column has an index, instead of returning rows.
files:
  - packages/quereus/src/planner/analysis/constraint-extractor.ts   # where an IN constraint is extracted / judged seekable
  - packages/quereus/src/planner/nodes/table-access-nodes.ts        # the plan check that refuses the seek ("seek key … references that table's own column")
repro: verified
severity: edge-case
likelihood: unusual
tradeoffs: The `or` spelling of the same filter plans fine for most column types, and only a table with an index on the filtered column reaches it, so a maintainer may rank it below planner work that affects common queries.
---

Filed from the lamina board (review of `sqllogic-create-index-sl7-corpus-fallout`; lamina tracker `quereus-in-list-naming-a-sibling-column-fails-to-plan`).

# What is wrong

An IN list whose values reference a column of the table being filtered is offered to the access-path rule as a seek constraint. The engine's own plan check then refuses the plan, because a seek key is evaluated before any row of the table is read and so cannot reference that table. The statement fails instead of falling back to a filter above the scan.

# Reproduction (verified on published 5.5.0; also reported on 5.4.0 and 5.6.0)

```js
import { Database } from '@quereus/quereus';
const db = new Database();
await db.exec("create table sm (k integer primary key, x text null, t datetime null)");
await db.exec("create index ix on sm (x)");
await db.exec("insert into sm values (1, 'junk', '2020-01-01T00:00:00Z'), (2, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')");
for await (const r of db.eval("select k from sm where x in (t, 'junk')")) console.log(r);
```

Expected `{ k: 1 }` — what `test/logic/15.1.4-datetime-comparison-normalization.sqllogic` lines 196-197 assert on the same table without the index. Actual:

```
Internal planner error: seek key on sm via index "ix" references that table's own column "t" (attribute 17). Seek keys are evaluated before any row of the table is read, so a key may reference other relations but never the table being sought. Offending key: t
```

`x in (k, 'junk')` (naming the primary key column) fails the same way.

# Expected

An IN constraint with any value referencing the constrained table is not seekable; it stays a residual filter, as an `or` of equalities already does. The fix belongs where the IN constraint is extracted or admitted as a seek candidate, not in the plan check, which is correctly catching it.

Related but distinct: `debt-or-in-collapse-drops-correlated-flag` (the merged IN loses its `correlated` mark for references to an *outer* row; this ticket is references to the *same* table).

# Why lamina cares

Lamina advertises each ordinary column's value tree as an index, so the seek is on offer for every column and `15.1.4-datetime-comparison-normalization.sqllogic` fails at line 197 on the lamina backend. Lamina carries it as a known failure until a fixed release is published.
