---
description: A `union all` that also reports which part each row came from loses that extra column when its tables are in storage that reports slow reads. The rows come back one value short, with no error.
architecture: docs/optimizer-parallel.md
files:
  - packages/quereus/src/planner/rules/parallel/rule-async-gather-union-all.ts   # `ruleAsyncGatherUnionAll`, `collectUnionAllChildren`: no check of `hasSurfacedFlags`
  - packages/quereus/test/optimizer/parallel-async-gather.spec.ts
repro: verified
severity: wrong-result
likelihood: unusual
difficulty: easy
tradeoffs: No storage module in this repository reports reads slow enough to reach the rule, so only a third-party module with a first-row latency of 25 ms or more is affected.
---

# Reproduction

`a` holds 1, 2 and `b` holds 2, 3, both in the test module `HighLatencyMemoryModule` (`test/optimizer/high-latency-fixture.ts`):

```sql
select * from (select id from a union all exists left as f select id from b) as u
-- expected: (1, true), (2, true), (2, true), (3, false)
-- today:    (1), (2), (2), (3)
```

Over the plain memory module the column is there. A union that has such a union as a part loses the column too.

# Why

The rule turns a `union all` into one node that reads all parts at the same time. That node passes the rows of the parts on and computes nothing, but it keeps the column list of the union, membership column included. `rule-set-operation-predicate-pushdown` leaves a set operation with membership columns alone (`hasSurfacedFlags`); this rule does not check.

A nested union with membership columns must also stay as it is when only the outer one has none, because `collectUnionAllChildren` takes nested unions apart.

`debt-physical-node-row-layout-matches-attributes` is the general test that would have found this.
