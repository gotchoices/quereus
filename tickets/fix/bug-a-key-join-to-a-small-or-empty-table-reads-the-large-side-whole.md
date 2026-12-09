---
description: A join on primary keys between a large table and small or empty ones reads the large table from end to end, even when a small side holds no rows, because the merge join collects its right input before reading its left, the merge-join rule never prices a seek per outer row, and a table the engine has only seen 1,000 rows or fewer of is planned as 1,000 rows.
files:
  - packages/quereus/src/runtime/emit/merge-join.ts   # ~l.123-134: every right row is collected into an array before any left row is read
  - packages/quereus/src/planner/rules/join/rule-monotonic-merge-join.ts   # ~l.145-154: prices merge, hash and a plain nested loop, never an index nested loop
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts   # the rule that does price an index nested loop
  - packages/quereus/src/core/database-cardinality-feedback.ts   # `record()` ~l.348: `if (Math.max(before, rows) <= policy.minRows) return;`
  - packages/quereus/src/planner/optimizer-tuning.ts   # `minRows: 1000`, `defaultRowEstimate: 1000`
  - packages/quereus/src/planner/stats/table-cardinality.ts   # `plannedRowCount`
repro: verified on 5.10.0 over a module that reports no table sizes; the three code sites read the same in 6.1.0 (read, not run)
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-join-to-a-small-or-empty-table-reads-the-other-table-whole`, found 2026-12-07 at the fix stage of a SiteCAD bug where two reads that run after every edit walked every entity). SiteCAD has rewritten its own read around it, so nothing there waits on this; any other read of this shape pays the cost.

# The read

```sql
select B.entity_id, E.component_id
from Boundary B
  join CutLimit F on F.entity_id = B.entity_id
  join Entity E on E.id = B.entity_id
```

Each table's primary key is the joined column. `Entity` holds 1,501 rows and has been read whole once (`select count(*) from Entity`); `Boundary` and `CutLimit` hold none. Plan:

```
INNER MERGE JOIN                        rows=1501
  INNER MERGE JOIN                      rows=null
    INDEX SCAN Boundary USING primary   rows=null
    INDEX SCAN CutLimit USING primary   rows=null
  INDEX SCAN Entity USING primary       rows=1501
```

The statement returns no row and reads every `Entity` row: 501 at 501 entities, 1,501 at 1,501, 5,001 at 5,001 (`select operation, count(*) from row_trace(?) group by operation` shows one `IndexScan(Entity)` per entity).

# Three causes, each a change asked for

**A. The merge join reads its right input to the end before it reads the left.** With an empty left input it has already read the whole right. By the emitter's code (read, not measured) it also keeps reading the left after the right is exhausted. Expected: when either input is empty, or once either is exhausted, stop. Reading the left input's first row before collecting the right would cover the empty case.

**B. The merge-join rule does not price a seek per outer row.** With exact sizes supplied through a throwaway `getRowCount` (`Boundary` 5, `CutLimit` 3, `Entity` 1,506), the plan was still a merge join over `INDEX SCAN Entity`, reading 1,506 rows to return 3. The optimizer log (`quereus:optimizer:rule:monotonic-merge-join`) said `Selecting monotonic merge-join on equi-pair … (merge=452.7, hash=604.8, nl=454.8)`, while for the inner 3 × 5 join `rule-join-physical-selection` had priced `index-nl=5.4`. Expected: the merge-join rule prices the index nested loop too, or physical selection can overrule the merge when a per-row seek is cheaper.

**C. A small table is planned as 1,000 rows, an empty one included.** `record()` discards an observed whole read when `max(planned, observed) <= minRows` (1,000), and the planned figure for a table with no statistics is the default 1,000. After `select * from CutLimit` and `select * from Boundary` had each returned 0 rows, the plan above was unchanged and still showed `rows=null` for both. With exact sizes supplied, the empty case planned as a nested loop with `INDEX SEEK Entity` and read 0 rows. Expected: an observed whole read of a small table, at least an empty one, is recorded so the next plan knows it. (A module can report sizes through `getRowCount`, but that hook must answer from memory in constant time, and not every module keeps a count.)

The same default shows in a recursive walk: a step `from chain C join Entity P on P.id = C.parent_id` was an index nested loop once the engine had read `Entity` whole with more than 1,000 rows, and a hash join over `INDEX SCAN Entity` otherwise (2,032 `Entity` rows for a walk of 3 rows at 500 entities).

# How to reproduce

Over a module that reports no table sizes (or the memory module with its size reporting bypassed): three tables keyed on the joined column, the large one with more than 1,000 rows and read whole once, the other two empty. Read `query_plan` of the join above, run it, and count the rows pulled from the large table with `row_trace`. For B, supply sizes of 3, 5 and about 1,500 and read the optimizer log named above. Each of A, B and C is a separate change; a test per change that counts rows read is the useful guard.
