---
description: The detailed text dump of a query plan gets about ten times longer with each nested subquery and also grows the longer the process runs, until it is replaced by an error text or the process stalls.
architecture: docs/architecture.md
files:
  - packages/quereus/src/planner/debug.ts   # `serializePlanTree`
  - packages/quereus/src/core/database.ts   # `getDebugPlan` with `verbose`
  - packages/quereus/src/core/statement.ts   # `getDebugPlan`
  - packages/quereus/src/planner/nodes/plan-node.ts   # `RowDescriptor`, `nextAttrId`
difficulty: easy
repro: verified
severity: edge-case
likelihood: unusual
tradeoffs: Only a debugging aid is affected, the short plan output works, and a fix changes the JSON that some tests search.
---
# The detailed plan dump grows until it fails

`serializePlanTree` returns JSON. It is used by `db.getDebugPlan(sql, { verbose: true })` and `stmt.getDebugPlan()`, and is exported.

Lengths measured with `getDebugPlan(…, { verbose: true })` on a two-column table:

| Query | Characters |
|---|---|
| `select *` from one nested `select … order by … limit` | 335,904 |
| two nested | 3,567,828 |
| three nested | 35,380,225 |
| `update t set pos = 1 where id = 1`, new process | 405,090 |
| the same with column ids 10,000 higher | 10,012,890 |

There are two causes, both in what the function writes:

- **Each relational child is written twice**, in full, under `children` and under `relations`. The output therefore doubles with every level of the plan.
- **Row descriptors are arrays indexed by column id.** Ids come from a counter shared by the whole process, so JSON writes a `null` for every id below the ones in use.

When the string gets too long, the result is `[Unserializable Object: Invalid string length]`. This made a test pass alone and fail in the full suite, where ids had passed 1.7 million. Other tests that search this output are exposed in the same way.

# Expected

The length depends on the plan only, and grows in proportion to its number of nodes.
