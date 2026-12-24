---
description: Asking, for each row, whether a view has any related rows reads the view's entire table when the view calculates one of its columns, although the same question asked of the table directly reads only the related rows.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/planner/rules/shared/access-leaf.ts   # `peelToSeekableAccessLeaf` / `isTrivialProject` — stops at a projection with a computed column
  - packages/quereus/src/planner/rules/join/index-nested-loop.ts   # the consumer that then builds no per-row lookup candidate
  - packages/quereus/src/planner/rules/subquery/rule-subquery-decorrelation.ts   # `decorrelateExistsInProjection` — builds the shape
repro: verified
severity: edge-case
likelihood: normal-use
tradeoffs: Rows are correct and an equally short spelling, `(select 1 … limit 1) is null`, already avoids the scan, while the fix touches a helper shared by several join and access rules.
---

# What happens

```sql
create table Fence (id integer primary key);
create table FenceSection (id integer primary key, fence_id integer, name text);
create index fs_f on FenceSection(fence_id);
create view FenceSectionStatus as select id, fence_id, name, id * 2 as twice from FenceSection;
-- 200 fences, 1,000 sections, 5 per fence

select s.id, (not exists (select 1 from FenceSectionStatus x where x.fence_id = s.id)) from Fence s where s.id = 7;
```

Counted with `row_trace`, this reads all 1,000 `FenceSection` rows. With `FenceSection` in place of the view it reads the 5 matching rows by index seek. SiteCAD measured the same on 6.3.0 at 20,000 rows. `twice` is not used by the query.

# Cause

A select-list `exists` becomes a left join with a match flag. From reading the code: its right side is a `Distinct` over a projection of the key columns over the view's own projection, and `peelToSeekableAccessLeaf` walks down only through projections made entirely of plain column references. The computed `twice` stops it, so no per-row index lookup is offered to the join's cost comparison.

# Expected

A computed column the join key does not depend on should not prevent the lookup: the view form should read the same rows as the table form.

Related: `bug-exists-in-select-list-reads-whole-inner-table` fixed the bare-table form. `feat-existence-flag-join-stops-at-first-match` concerns stopping after the first matching row and does not cover this. SiteCAD has switched to the other spelling and is not waiting on it.
