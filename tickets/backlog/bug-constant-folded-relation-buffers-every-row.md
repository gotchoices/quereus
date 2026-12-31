description: Reading all of a very long constant series, such as all the numbers from 1 to 100 million, can crash the process by running out of memory, because the engine keeps a copy of every row it has read. The same query written with a parameter needs almost no memory.
files:
  - packages/quereus/src/runtime/folded-relation.ts            # FoldedEvaluation keeps every row it has pulled
  - packages/quereus/src/planner/analysis/const-evaluator.ts   # createRuntimeRelationalEvaluator
  - packages/quereus/src/planner/analysis/const-pass.ts        # replaceBorderNodes chooses what gets folded
  - packages/quereus/src/planner/nodes/values-node.ts          # TableLiteralNode
architecture: docs/optimizer-const.md#5-folding-relational-constants
repro: verified
severity: edge-case
likelihood: unusual
tradeoffs: Keeping the rows is what lets a folded relation be scanned repeatedly without re-evaluation, and very long constant relations are rare, so a size limit adds planner logic for a case most users never reach.
----

Constant folding replaces a relational subtree with no runtime inputs by a `TableLiteralNode` over a `FoldedRelation`. Its rows stream as they are produced, but each one is also kept, so that a later read need not compute it again. For a relation of unknown or large size, a full read therefore uses memory that grows with the row count, where the parameterized form uses none.

Reproduction, on Node with `--max-old-space-size=256`, measured 2026-12-31:

```sql
select value from generate_series(1, 100000000);   -- first 6 rows: returned in 29 ms
select value from generate_series(1, 100000000);   -- read on: FATAL ERROR: JavaScript heap out of memory
select value from generate_series(1, ?);           -- 100000000 bound, 12 million rows read: 51 MB of heap in use
```

Until `feat-statement-work-limit` the first form crashed too, because every row was collected before the first was returned. What remains is the full read. The crash is a V8 heap failure, so it cannot be caught as a SQL error. A caller can bound it with `{ workLimit }`, which stops the read at the limit.

Expected behaviour: a query over a constant relation does not need memory proportional to that relation's size merely because its inputs are constants. It should either stop keeping rows once there are many, or decline to fold a relation known to be large. `generate_series` already advertises `estimatedRows` from its literal bounds, so a size signal exists for that function.
