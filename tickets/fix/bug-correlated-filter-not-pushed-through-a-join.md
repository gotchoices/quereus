---
description: Looking up rows of a view by a column of the row a query is currently on reads every row of the view's tables when the view's body joins two tables, even though the same lookup against a fixed value reads one row of each. SiteCAD's parameter-value view, a union of joins, is read whole once per outer row because of it.
architecture: docs/optimizer-rule-families.md#predicate-analysis-and-pushdown
files:
  - packages/quereus/src/planner/rules/predicate/rule-join-predicate-pushdown.ts   # the NOTE under "Refusals": a conjunct naming an outer column "sees an id in neither side's set and is declined … sound but pessimistic … left alone until a real correlated body is measured losing a seek to it"
  - packages/quereus/src/planner/analysis/predicate-dependencies.ts   # its `correlated` set, which that NOTE names as the swap
repro: verified on 6.3.0, plain Quereus `Database` (script below), and in SiteCAD over Lamina with row_trace
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-key-from-another-table-is-not-passed-into-a-view-over-a-union`, measured 2026-12-16 on 6.3.0). It is what is left of SiteCAD's `quereus-a-correlated-not-exists-scans-the-inner-table` after 6.2.0: `bug-exists-in-select-list-reads-whole-inner-table` and `bug-correlated-filter-not-pushed-into-view-with-computed-column` fixed the two arms as filed, and the union-view instance recorded there on 2026-12-09 is unchanged.

This is the measurement the NOTE in `rule-join-predicate-pushdown.ts` waits for: a real correlated body losing a seek to the refusal.

# Reproduction (plain Quereus 6.3.0, run)

```sql
create table O (id integer primary key);
create table A (id integer primary key, v integer);
create table B (id integer primary key, w integer);
create table C (id integer primary key, v integer);
create view JoinView as select a.id as id, b.w as w from A a left join B b on b.id = a.id;
create view InnerJoinView as select a.id as id, b.w as w from A a join B b on b.id = a.id;
create view LateralView as select a.id as id, j.value as x from A a cross join lateral json_each('[1,2]') j;
create view UnionView as select id, v from A union all select id, v from C;
-- 2,000 rows in each table, ids 1..2000
```

Rows read, counted with `select operation, count(*) from row_trace(?) group by operation`:

| view | `… from V x where x.id = 1999` | `select o.id, (select x.id from V x where x.id = o.id limit 1) from O o where o.id = 1999` |
|---|---|---|
| `JoinView` (left join) | `IndexSeek(A)=1 IndexSeek(B)=1` | `IndexScan(A)=1999 IndexScan(B)=2000`; plan `FILTER x.id = o.id` over `LEFT MERGE JOIN` over two `INDEX SCAN`s |
| `InnerJoinView` | `IndexSeek(A)=1 IndexSeek(B)=1` | `IndexScan(A)=1999 IndexScan(B)=2000`; `FILTER` over `INNER MERGE JOIN` |
| `LateralView` (cross join lateral) | `IndexSeek(A)=1` | `IndexScan(A)=1999`; `FILTER` over `CROSS JOIN` |
| `UnionView` (no join) | `IndexSeek(A)=1 IndexSeek(C)=1` | `IndexSeek(A)=1` |

So a correlated equality crosses a Project (since 6.2.0) and a set operation, and stops at the first join it meets; the same equality against a literal goes through.

# Where SiteCAD meets it

SiteCAD's `EffectiveParameter` view is a `union all` of three keyed reads (one of them a join), a lateral `json_each` over each row's parameter list, and a left join to a keyed table of stored values. A filter `entity_id = <value>` seeks every table it reads. A correlated one, `select i.entity_id, (select x.value from EffectiveParameter x where x.entity_id = i.entity_id and x.name = 'flow') from Instance i where i.entity_id = 1002`, plans `FILTER x.entity_id = i.entity_id` above the view's left join and reads every row of every table once per outer row: at 3,000 copies of one solid (18,006 view rows), `IndexScan(Instance)=3000 IndexScan(EntityProp)=2000` for one outer row, and 40,000 `EntityProp` rows for 20 outer rows (Lamina-backed store, 2026-12-16). Reads that total a parameter over a few rows of another table therefore have to read the view whole once, by a join, and SiteCAD's documentation tells library authors so.

# Asked

Pass a correlated equality on a join's output column into the side that owns the column, as a literal one is, for inner, left (preserved side) and lateral cross joins. The NOTE already names the change: take outer ids from `predicate-dependencies.ts`'s `correlated` set and ignore them instead of refusing on them.

# Also seen, not asked by SiteCAD

A select-list `exists` / `not exists` over a view that computes a column still reads the view's whole table on 6.3.0: `select s.id, (not exists (select 1 from FenceSectionStatus x where x.fence_id = s.id)) from Fence s where s.id = ?`, with `FenceSectionStatus` = `select id, fence_id, name, id * 2 as twice from FenceSection`, read `IndexScan(FenceSection)=20000` for one outer row at 20,000 rows (10 per fence). The existence-flag join's right side is `Distinct(Project(keys, Project-with-computed-column(scan)))`, and `peelToSeekableAccessLeaf` admits only a trivial Project, so no index-nested-loop candidate is built. Over the bare table it seeks. SiteCAD now writes that test as `(select 1 … limit 1) is null`, which seeks over both since 6.2.0, so nothing in SiteCAD waits on this; recorded because `bug-exists-in-select-list-reads-whole-inner-table` reads as covering every select-list `exists`.
