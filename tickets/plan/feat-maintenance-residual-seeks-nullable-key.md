description: When a maintained table's source key column reads as nullable, the per-key maintenance residual gets a NULL-safe filter that no module can seek on, so every source write scans the whole source table.
architecture: docs/mv-maintenance.md#prefix-delete-single-source-lateral-tvf-fan-out-shape
files: packages/quereus/src/planner/analysis/key-filter.ts (`injectKeyFilter`, the `(col IS NULL AND :pk IS NULL) OR col = :pk` form), packages/quereus/src/core/database-materialized-views-plan-builders.ts (`compileResidual`), packages/quereus/src/core/database-assertions.ts (the assertion residual), packages/quereus/src/planner/analysis/constraint-extractor.ts (`tryExtractOrBranches`)
----

# Maintenance residual seeks a nullable key

Reported from SiteCAD (its ticket `quereus-maintenance-residual-seeks-a-nullable-key`).

## What happens

```sql
table EntityTag using memory { … } maintained as
  select e.id as entity_id, s.tag, s.level
  from Entity e cross join lateral name_segments(…) s where e.id is not null
```

Maintenance takes `prefix-delete`: per changed `Entity` key it runs the body with a key filter injected. For a key column whose read type is nullable, `key-filter.ts` writes `(id IS NULL AND :pk0 IS NULL) OR id = :pk0`. `tryExtractOrBranches` leaves the whole OR as a filter because the first branch's `:pk0 IS NULL` names no column, so on lamina the residual plans as `Filter … over INDEX SCAN Entity USING _primary_`. On memory it seeks, since there `id` reads never-null.

Lamina reports `Entity.id`'s NOT NULL unverified after every reopen and every remote admission until its validator re-checks, so in those windows every `Entity` write scans: 438–465 ms per one-row update at 20,000 rows, vs 6–17 ms when verified (SiteCAD, 5.10.0, 2026-12-04).

## Proposed (A)

For a binding whose key includes a nullable column, compile the residual twice: plain `col = :pkN` on every column, and `col IS NULL` on each nullable one. At dispatch, a key tuple with no null component binds to the first; any other binds to the second (or the existing degrade-to-rebuild escape, since a null key is rare). Both forms push to every module today. `compileResidual` and the assertion residual share `injectKeyFilter`, so both gain.

Rejected: B, carry a parameter-only conjunct as a runtime guard (a new constraint shape every module must learn); C, a pushed `col IS :pk` null-safe equality (a new operator in every module's planner). A narrower fix — simplify the injected filter against the body's own `e.id is not null` — would fix this body only.

## Tests

A plan test that the residual over a nullable-key source on a store-backed table seeks; a sqllogic case maintaining a body over a nullable key where one source row has a null key (insert, update, delete), compared against a full rebuild.
