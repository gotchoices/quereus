description: A maintained inner join is kept by bounded work only when a declared foreign key proves no driving row is lost; a join that keeps only matching rows is rebuilt in full on every write. Maintain it by finding the affected driving rows from the driving table alone.
architecture: docs/mv-maintenance.md#join-residual-11-innercross-join-shape
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts (`buildJoinResidualPlan`, `proveOneToOneJoin`, `compileLookupMembershipResidual`), packages/quereus/src/core/database-materialized-views-apply.ts (`applyLookupResidual`)
----

# Maintain an inner join that drops unmatched rows

Reported from SiteCAD (its ticket `quereus-maintains-a-join-that-drops-unmatched-rows`; one of three Quereus changes its tag view needs, with `feat-mv-maintains-scalar-aggregate` and `feat-mv-maintains-join-on-shared-key`).

## Need

```sql
SharedTag    = select tag from TagCount where n >= 2      -- maintained
EntityShared = select et.entity_id, et.tag
               from EntityTag et join SharedTag s on s.tag = et.tag
```

Keyed by `EntityTag`'s primary key `(entity_id, tag)`; each `EntityTag` row matches at most one `SharedTag` row, and most match none. `proveOneToOneJoin` fails (no foreign key can hold, the join drops rows by design), so it falls to the full-rebuild floor.

The gate exists for lookup-side deletions: the reverse recompute (and `compileLookupMembershipResidual`) is keyed on `P`'s key and reaches `T` through the join, so once `P`'s row is gone it returns nothing and the stale output rows are never deleted.

## Proposed

Accept an inner, equality-only join, output keyed by `T`'s primary key, where `P`'s join columns are a key of `P`, without the no-row-loss proof:

- **`T` side:** unchanged; a recompute that returns no row deletes its key.
- **`P` side:** for each changed `P` key `k` (old and new), find candidates from `T` alone — `select T.pk from T where T.fk = :k` — which still answers after `P`'s row is gone; then apply the keyed diff `applyLookupResidual` already applies (delete candidates the recompute no longer yields, upsert the rest).
- **Reading `T` by its join column** must be a seek. Either plan the candidate read against a covering maintained table keyed `(tag, entity_id)` that the user declares, or read candidates from the output's own backing when indexed by the join column — Nate's choice.

A `P` change costs the number of `T` rows carrying its key; `shouldDegradeToRebuild` caps a large fan-out at one rebuild.

## Tests

Against a full rebuild after each step: a `P` row deleted while two `T` rows match (both output rows deleted); a `T` row's join column moving from matched to unmatched and back; one statement changing a `T` row and its `P` row (order of the two recomputes must not matter); composite join keys; a nullable `T` join column (null never matches).
