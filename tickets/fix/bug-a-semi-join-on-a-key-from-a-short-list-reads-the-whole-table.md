---
description: A read that keeps only the rows whose key is in a short list (`where e.id in (select cast(value as integer) from json_each(?))`) reads the whole table, and every table joined after it, instead of seeking the listed keys. Two planner causes. (1) The key-set seek is refused under a merge join because `seekPreservesTargetOrder` compares the seek's index name with the walk's, and a module that names each plan uniquely never matches. (2) `estimateJoinRows(…, 'semi')` gives half the left side whatever the key list holds, so the joins after it are planned for hundreds of rows instead of a few.
files:
  - packages/quereus/src/planner/nodes/key-set-semi-join-node.ts   # `seekPreservesTargetOrder`, the name test at l.76
  - packages/quereus/src/planner/rules/access/rule-key-set-seek.ts   # the merge-arm decline at ~l.592-600; the key-type gate at ~l.353
  - packages/quereus/src/planner/nodes/join-utils.ts   # `estimateJoinRows`, the `semi` case (`left × 0.5`)
repro: measured on 6.1.0 through lamina's vtab module (SiteCAD's in-process worker); both changes tried as throwaway edits to the installed dist/ and reverted. Not yet reproduced on Quereus's own memory tables, whose seek and walk may share a name, so cause 1 may need a test module that names its plans uniquely.
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-semi-join-on-a-key-from-a-short-list-reads-the-whole-table`, found 2026-12-11 by the fix stage of `bug-a-read-filtered-by-a-json-list-of-ids-reads-every-row`). SiteCAD's ticket waits on a release carrying both changes, then writes the list's type (`cast(value as integer)`) at about 215 sites.

# The read

One template row and N copies joined to it:

```sql
select e.id as id, t.name as template
  from Entity e join Instance i on i.entity_id = e.id join Entity t on t.id = i.prototype_id join Solid s on s.entity_id = t.id
 where e.id in (select cast(value as integer) from json_each('[150,151,152]'))
   and t.name in (select cast(value as text) from json_each('["Template"]'))
 order by e.id
```

Rows each table handed the engine (`row_trace`):

| | 1,500 copies | 5,000 copies |
|---|---|---|
| 6.1.0 as shipped | Entity 3,004, Instance 1,500, Solid 1 | Entity 10,004, Instance 5,000, Solid 1 |
| with change 1 only | Entity 1,505, Instance 1,500, Solid 1 | Entity 5,005, Instance 5,000, Solid 1 |
| with changes 1 and 2 | Entity 3 + 3, Instance 3, Solid 3 | the same |
| literal list, `e.id in (150, 151, 152) and t.name in ('Template')` | Entity 6, Instance 3, Solid 3 | the same |

On the single-table read `select e.id from Entity e where e.id in (select cast(value as integer) from json_each(?))`, change 1 alone takes the rows read from 1,502 to 3 (and 5,002 to 3).

# Cause 1: the order check compares index names

`seekPreservesTargetOrder` requires `walk.index.name === pushdown.accessPath.index.name` (l.76). Here the walk is `INDEX SCAN Entity USING primary` (descriptor `_primary_`) and lamina's answer to the seek probe is named `_primary_4`, so the rule logs `decline: merge join propagates the probe order and the seek cannot reproduce it`.

The order is in fact the same: lamina's `column-in` seek sorts its keys and walks the primary key in ascending order, advertises `providesOrdering` on the key column, and gives a descriptor with `role: 'primary'` and the primary key's columns. Lamina cannot drop the suffix: it names each plan uniquely so that two plans over one index in one statement (one ascending, one descending) do not overwrite each other in its plan registry. So every seek lamina offers fails this test, on primary and secondary indexes alike (`_column_<c>_<n>` against the walk's `_column_<c>_<m>`).

Asked: decide whether two descriptors name the same index from what they describe rather than from their names: both `role: 'primary'`, or the same single key column with the same direction and collation (the function already requires a single key column and an ordering on it). The throwaway that measured the table accepted any two `role: 'primary'` descriptors.

# Cause 2: a semi join is estimated at half its left side

`estimateJoinRows(left, right, 'semi')` returns `max(1, floor(left × 0.5))`. With a 10-row key list against `Entity` (1,502 rows) the semi join is estimated at 751, so the joins after it are planned for 751 rows: a merge join over `INDEX SCAN Instance`, and hash joins over `INDEX SCAN Entity` (the template side) and `INDEX SCAN Solid`. With the literal list the module reports the member count, the estimate is 3, and every later join is an index seek.

Asked: when the left side's join column is a key (unique), bound the estimate by the right side's rows. The throwaway used `min(right, floor(left × 0.5))` for every semi join, which is wrong for a non-unique column and only showed the effect: the plan became nested-loop seeks into `Instance`, `Entity` and `Solid`. It also helps without change 1: the `json_each` form, still scanning `Entity` for the semi join itself, then sought the other three tables (Entity 1,502 + 3, Instance 3, Solid 3).

# Not asked: the key-type gate

`json_each`'s `value` is typed `ANY`, and the rule refuses to seek an `INTEGER` key with an `ANY` list (`decline: INTEGER and ANY do not share a seek key space`, ~l.353). That refusal is sound: text compares equal to a number by value, so a seek with a raw text key could miss a row. SiteCAD will cast its lists. If you would rather have the engine convert each key of an `ANY` list the way `=` compares, so that a plain `select value from json_each(?)` seeks, say so in the fix: SiteCAD's ticket then drops its cast step.
