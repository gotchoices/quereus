---
description: When a query keeps only the rows whose key is in a short list built at run time, and the engine does not yet know how big the table is, it forgets that the list caps the result and plans every join after it as if the whole table came through, so the first run of the query in a session reads the large tables whole instead of looking up a few rows. SiteCAD's library scripts read every entity once per session this way.
architecture: docs/optimizer-costing.md#statistics-abstraction
files:
  - packages/quereus/src/planner/util/key-utils.ts   # `semiJoinRowCap` ~l.375: returns undefined when `probeRows` is undefined, though `keyRows` alone is a proven cap
  - packages/quereus/src/planner/nodes/key-set-semi-join-node.ts   # `semiRows` (~l.270) and `computePhysical` (~l.312) both route through the cap
  - packages/quereus/src/planner/nodes/join-utils.ts   # `joinPhysicalRows` / `estimateJoinRows`: undefined when either side is
  - docs/optimizer-costing.md   # the semi-cap paragraph: "That cap is clamped against the heuristic rather than replacing it"
repro: measured in SiteCAD on 6.3.0 (its in-process worker over Lamina, rows counted with an `InstructionTracer`, a fresh session per run); the code site was read, not stepped through; a Quereus-only reproduction is described below but not run.
---

Filed from the SiteCAD board (SiteCAD ticket `bug-a-read-filtered-by-a-json-list-of-ids-reads-every-row`, measured 2026-12-17 on 6.3.0). It is what is left after `bug-a-semi-join-on-a-key-from-a-short-list-reads-the-whole-table` and `seek-an-untyped-key-list-by-storage-class`: once the engine knows the table's size, the read below now looks up only the listed rows, as those tickets asked. On a run planned before it knows the size, it still reads the table whole.

# The read

A SiteCAD library script's statement, with its two lists bound as JSON text, `'[103,250,390]'` and `'["Template"]'`:

```sql
select e.id as id, t.name as template
  from Entity e join Instance i on i.entity_id = e.id join Entity t on t.id = i.prototype_id join Solid s on s.entity_id = t.id
 where e.id in (select value from json_each(?)) and t.name in (select value from json_each(?))
 order by e.id
```

`Entity`, `Instance` and `Solid` are keyed on `id`, `entity_id` and `entity_id`. The scenario holds one template (`Entity` 2, with a `Solid` row) and N placed copies of it (`Entity` and `Instance` rows 100 … 99 + N). Lamina, the table module, reports no row count for a table until the engine has read it whole once (the engine's cardinality feedback then records it).

# Measured (6.3.0, rows each table handed the engine, a fresh session per row of the table)

| copies | form | run 1 | run 2 and later |
|---|---|---|---|
| 1,500 | as written | Entity 1,505, Instance 292, Solid 1 | Entity 6, Instance 3, Solid 1 |
| 5,000 | as written | Entity 5,005, Instance 292, Solid 1 | Entity 6, Instance 3, Solid 1 |
| 1,500 / 5,000 | `select cast(value as integer)` / `cast(value as text)` | the same as written | the same as written |
| 1,500 / 5,000 | literal lists, `e.id in (103, 250, 390) and t.name in ('Template')` | Entity 6, Instance 3, Solid 3 | the same |
| 1,500 | as written, after a `select count(*) from Entity` | Entity 6, Instance 3, Solid 3 | the same |
| 1,500 | `select id, name from Entity where id in (select value from json_each(?))`, the list alone | Entity 3 | Entity 3 |

Run 1's `Entity` count is the template side `t` read whole for a hash join, plus the three listed rows; `Instance` is a merge join walking `Instance` in key order up to the highest listed id. Run 1 itself reads `Entity` whole, which teaches the engine its size, so run 2 is planned well.

# Why

`query_plan` before the engine knows the sizes (values written into the text):

```
SORT                        est=null
 PROJECT                    est=null
  HASHJOIN (semi, t.name)   est=null
   HASHJOIN (s)             est=null
    HASHJOIN (t)            est=null
     MERGEJOIN (i)          est=null
      KEY SET SEMI JOIN on e.id via _primary_4   est=null
       INDEX SCAN Entity    est=null
       SORT ← json_each     est=10
```

and after one whole read of `Entity`: `INDEX SCAN Entity est=1502`, `KEY SET SEMI JOIN est=10`, and every join above it an index nested loop of seeks.

The key-set semi join's target column is `Entity`'s primary key, so its output can hold at most one row per key, and the key side is estimated at 10. That is the proven cap docs/optimizer-costing.md describes ("a semi join whose PROBE-side join column is unique is bounded by its key side"). But `semiJoinRowCap` returns `undefined` when the probe side's row count is `undefined` (`if (typeof probeRows !== 'number' || typeof keyRows !== 'number') return undefined;`), because the cap is "clamped against the heuristic", and with an unknown probe side there is no heuristic. So the semi join reports no estimate, every join above it reports none, and join selection falls back to hash and merge joins over whole-table scans.

The literal list does not hit this: Lamina reports the list's member count as the seek's estimate, so the plan is sized from the start. The single-table form does not either: there is nothing above the semi join to mis-plan, and the node's own runtime choice between seeking and walking reads three rows.

# Asked

When the probe column is unique and the key side's row count is known, report the key side's count as the semi join's estimate even when the probe side's count is unknown: it is an upper bound either way, and with no heuristic to clamp against it is the only number there is. With both known, keep today's `min(keyRows, heuristic)`.

The `cast(value as integer)` form needs nothing extra: it measured the same as the uncast form before and after.

Not a fix on SiteCAD's side: reading `Entity` whole once at the start of a session so the engine learns its size. That costs the same whole read it would save, and every table a key list filters would need it.

# Reproduction (Quereus only, not run)

A table module that reports no row count until read (or a memory table with statistics cleared, if one can be made to report none), tables `E (id integer primary key, name text)` with 1,500 rows, `I (entity_id integer primary key, prototype_id integer)` with 1,499 rows naming `E` row 2, and `S (entity_id integer primary key)` with one row, 2. Without reading any of them first, run the read above over them, with `?` bound to `'[103,250,390]'` and `'["Template"]'` and `E` row 2 named `Template`, counting rows per table with `stmt.iterateRowsWithTrace(params, new CollectingInstructionTracer())`. Expected: about 6 rows of `E`, 3 of `I`. Observed in SiteCAD: `E` read whole. Unit-level: `analyzeJoinKeyCoverage('semi', …, coveragePairs on a unique probe column, leftRows = undefined, rightRows = 10, …).estimatedRows` should be 10 and is `undefined`.

# When it lands

SiteCAD's guard (`packages/site-cad/src/test/reads-after-a-write-do-not-grow.test.ts`, "the irrigation copies read") counts this read only after the engine knows `Entity`'s size; on the next Quereus move it should count run 1 as well.
