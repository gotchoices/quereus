description: A maintained join, left join or not-exists between two tables keyed by the same columns is rebuilt in full on every write, though a write at one key can change only that key's output row; recompute just that key.
architecture: docs/mv-maintenance.md#join-residual-11-innercross-join-shape
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts (`tryBuildBoundedDeltaArm`, `buildJoinResidualPlan`, `proveOneToOneJoin`)
----

# Maintain a join of two tables on their shared key

Reported from SiteCAD (its ticket `quereus-maintains-a-join-of-two-tables-on-their-shared-key`; one of three Quereus changes its tag view needs, with `feat-mv-maintains-scalar-aggregate` and `feat-mv-maintains-join-that-drops-unmatched-rows`).

## Need

```sql
-- entities none of whose tags another entity carries (anti-join)
Loose     = select e.entity_id from EntityTagN e
            where not exists (select 1 from EntitySharedN s where s.entity_id = e.entity_id)
-- inner join, no declared foreign key
LooseRows = select l.entity_id, tag_sort_key(e.name) as sort_key, e.sibling_order
            from Loose l join Entity e on e.id = l.entity_id
```

`EntityTagN`, `EntitySharedN` are `group by entity_id` maintained counts; `Entity` is keyed by `id`. Today `buildJoinResidualPlan` accepts only an inner/cross join proven one-to-one by a declared not-null foreign key, so both fall to the full-rebuild floor.

## Proposed

When both sources are keyed by the same columns `c` (primary key or unique not-null key on each), the join equates exactly those keys, and the output is keyed by `c`, the output row at `x` depends only on each source's row at `x`. So a write to either source at `x` (old and new key) recomputes the body with `c = :x` on both sides and applies the keyed diff: upsert the returned row, delete `x` if none. Sound for inner join, left join (either direction), and anti-join as `not exists` or `left join … where p.c is null`, with no foreign key. A `where` over either side is evaluated inside the per-key recompute. Cost: two key seeks per changed key. It generalises today's one-to-one arm when both primary keys are the join key.

## Tests

Against a full rebuild after each step: the anti-join's key gains its first `P` row, loses its last, and `T`'s row is deleted while `P`'s stays; left join with `P`'s row appearing and disappearing; one statement writing both sources at the same key and at different keys; a composite key, declared in a different column order on the two sources.
