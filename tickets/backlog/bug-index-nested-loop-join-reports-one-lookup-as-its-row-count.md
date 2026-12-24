---
description: When a join looks up its second table once per row of the first, the planner can take the size of one lookup as the size of the whole join, so query plans show far too few rows.
prereq: bug-grouping-over-a-lateral-function-merges-different-groups
architecture: docs/optimizer-costing.md
files:
  - packages/quereus/src/planner/util/key-utils.ts   # `analyzeJoinKeyCoverage`, the inner / cross and right row caps, and `semiJoinRowCap`
  - packages/quereus/src/planner/nodes/join-node.ts   # passes `rightRows` from the seek
  - packages/quereus/src/planner/cache/correlation-detector.ts   # `readsColumnsOf`
repro: verified
severity: cosmetic
likelihood: normal-use
tradeoffs: Results are correct, the seek is chosen late in optimization so few later decisions read the number, and correcting it may change recorded plan outputs.
---

# What happens

```sql
create table p (id integer primary key, name text) using memory;   -- 5 rows, ids 1..5
create table c (id integer primary key, pid integer, x text) using memory;   -- 3000 rows, pid = id
create index c_pid on c(pid);
analyze;
select c.id, p.name from p join c on c.pid = p.id;
```

The plan scans `p` and seeks into `c` through `c_pid` for each row. The join node reports `estimatedRows` 1; the query returns 5 rows. Seen on `main` at 303106218 (2026-12-24).

# Why

The join predicate covers a unique key of the left side, so `analyzeJoinKeyCoverage` caps the output at the right side's row count: each right row can match at most one left row. That holds when `rightRows` is the size of the whole right relation. Here the right side is a seek that reads the left row, so its count is the size of *one* lookup. `JoinKeyCoverageResult.estimatedRows` is documented as a proven cap, and `joinPhysicalRows` prefers it outright. `semiJoinRowCap` uses `rightRows` the same way; that path was read in the source, not run.

# Expected

A row count taken from a right side that reads the left side's columns is a count per left row, and must not cap the whole join. An estimate for such a join would be the left count times the per-lookup count, limited by any cap that is really proven.

This differs from the prerequisite's test: that one exempts lookups into a stored table, because their keys hold across lookups. Their row *counts* do not, so this needs the plain "right reads left" question.
