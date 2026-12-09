---
description: A correlated `exists` or `not exists` in a select list is rewritten into a left join over an uncorrelated scan of the inner table, so asking whether one row has any child rows reads the whole child table (20,000 rows for one outer row), where the same test written as a scalar subquery seeks one row. Separately, a correlated equality is not passed below a view's select list when the view computes a column.
files:
  - packages/quereus/src/planner/rules/subquery/rule-subquery-decorrelation.ts   # `ruleExistsInSelectDecorrelation`: rewrites every recognised correlated exists in a select list, with no cost comparison
repro: verified on 5.10.0 and re-read (plans) on 6.1.0 over Quereus's own in-memory tables with a declared index on the inner column
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-correlated-not-exists-scans-the-inner-table`, found 2026-12-07). SiteCAD now writes the test three different ways to avoid the scan, so nothing there waits on this.

# Fixture

```sql
create table Fence (id integer primary key, name text not null, state text not null);   -- three rows
create table FenceSection (id integer primary key, fence_id integer not null references Fence(id), name text not null);
create index FenceSection_fence on FenceSection (fence_id);
create view FenceSectionStatus as select id, fence_id, name, id * 2 as twice from FenceSection;
-- FenceSection filled with rows alternating fence_id 1 and 2, so fence 3 has none
```

Rows read below are the rows of `FenceSection` handed to the engine for one execution, at 200, 2,000 and 20,000 rows in `FenceSection`.

# Arm 1: a correlated exists in a select list scans the inner table

```sql
select s.id, (not exists (select 1 from FenceSection x where x.fence_id = s.id)) as t from Fence s where s.id = ?
```

```
PROJECT  SELECT s.id, not exists (select 1 from FenceSection as x where x.fence_id = s.id) AS t
  JOIN  LEFT JOIN ON condition                                         rows=1
    ALIAS s > INDEXSEEK  INDEX SEEK Fence USING _primary_1             rows=1
    CACHE (memory, threshold=2000)                                     rows=null
      DISTINCT
        PROJECT  SELECT fence_id
          ALIAS x > INDEXSCAN  INDEX SCAN FenceSection USING primary   rows=null
  UNARYOP  NOT __exists_326
```

Rows read: 200 / 2,000 / 20,000, for a fence with sections and for one with none (470–620 ms at 20,000). `exists (…)` without `not` plans the same way, and `(select count(*) … ) = 0` becomes the same scan under a hash aggregate. The same question as a scalar subquery, `((select 1 from FenceSection x where x.fence_id = s.id limit 1) is null)`, plans as an `INDEX SEEK FenceSection` under the subquery and reads 1 row (0 for a fence with none) at every size, 3–14 ms at 20,000.

Cause: `ruleExistsInSelectDecorrelation` rewrites every correlated `exists` it recognises in a select list into that left join, without comparing costs. The inner side is planned uncorrelated on purpose, which is why its row estimate is null. With one outer row found by key and a seekable inner correlation column, the rewrite turns one seek into a scan.

Expected: a correlated `exists` / `not exists` in a select list costs no more than the scalar form when the outer side is small and the inner correlation column can be sought: leave it correlated in that case, or seek the join's right side per outer row.

Noted, not reproduced on demand: the same test in a `where` clause planned as an anti join with a seek and read no inner rows in most runs, but read all 20,000 in one run at that size.

# Arm 2: a correlated equality is not passed into a view with a computed column

```sql
select s.id, ((select 1 from FenceSectionStatus x where x.fence_id = s.id limit 1) is null) as t from Fence s where s.id = ?
```

```
… SCALARSUBQUERY > LIMITOFFSET LIMIT 1 > PROJECT SELECT 1 > ALIAS x
    FILTER  WHERE x.fence_id = s.id
      PROJECT  SELECT id, fence_id, name, id * 2 AS twice
        INDEXSCAN  INDEX SCAN FenceSection USING primary
```

Rows read: 1 for a fence with sections (the scan stops at the first match), 200 / 2,000 / 20,000 for a fence with none (580–670 ms at 20,000); in a read of several outer rows, one scan per outer row. The same comparison against a literal or bound value (`x.fence_id = 3`) is passed below the view's select list and seeks (1 and 0 rows at every size). A view with no computed column seeks under the correlated form too; a derived table written in place of the view does not. A view with a left join and a correlated subquery among its columns behaved as the computed one (400 / 4,000 / 40,000 rows correlated, 2.3 s at 20,000).

Expected: a correlated equality on a plain column of a view or derived table is passed below a select list that computes other columns, as a literal one is.

Arm 1 and arm 2 are separate changes; a plan test per arm that counts the inner rows read is the useful guard.
