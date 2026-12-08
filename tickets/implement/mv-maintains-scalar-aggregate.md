description: A maintained count or sum with no group by is recomputed from every source row on each write, though adding or removing one row only changes it by one; give it the same add-and-subtract maintenance grouped counts already have.
architecture: docs/mv-maintenance.md#delta-aggregate-fast-path-arithmetic-maintenance-zero-source-reads
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts (`tryBuildBoundedDeltaArm`, `buildAggregateResidualPlan`, `buildDeltaAggregateDescriptor`, `buildMaintenancePlan`, `compileWholeBodyScheduler`), packages/quereus/src/core/database-materialized-views-apply.ts (`computeDeltaAggregateOps`), packages/quereus/src/core/database-materialized-views-plans.ts (`DeltaAggregateDescriptor`), packages/quereus/test/incremental/delta-aggregate.spec.ts, packages/quereus/test/incremental/maintenance-equivalence.spec.ts, docs/mv-maintenance.md, docs/materialized-views.md
----
# Maintain a scalar (no `group by`) aggregate by delta

Reported from SiteCAD (its ticket `quereus-maintains-a-count-without-group-by`; one of three Quereus changes its tag view needs, with `feat-mv-maintains-join-on-shared-key` and `feat-mv-maintains-join-that-drops-unmatched-rows`).

```sql
create materialized view LooseTotal as select count(*) as n from Loose
```

Today `buildAggregateResidualPlan` returns `null` for an aggregate with no `group by`, so the body lands on the full-rebuild floor: every write to `Loose` re-counts the whole table (156–161 ms at 20,000 rows in SiteCAD), and past `materialized_view_rebuild_row_threshold` (default 10,000 rows, read from `analyze` statistics) the view cannot be created at all.

## Design

A scalar aggregate is one group whose key is empty. Its backing table already has an empty primary key — verified against the built engine: `create materialized view … as select count(*) …` registers a backing with `primaryKeyDefinition = []`, and the floor keeps it at exactly one row (`{n:0, cv:0, s:null}` over an empty source). So the existing delta-aggregate machinery fits with the group key set to `[]`:

- `accumulateDeltaAggregates` reads `plan.backingPkSourceCols` (empty) → every change folds into the one group, canonical key `canonKeyValues([])`.
- `computeDeltaAggregateOps` point-reads the stored row with `scanEffective(connection, { equalityPrefix: [] })` → the singleton row (an empty prefix is an unbounded scan in `scan-layer.ts`).
- `buildPrimaryKeyFromValues([], [])` returns `[]` (singleton key) — `vtab/memory/utils/primary-key.ts`.

**The one semantic difference from a grouped aggregate:** the row always exists. Over an empty source the body returns one row (`count` 0, `sum`/`avg` NULL), never zero rows. So when the multiplicity witness (the stored `count(*)`) finalizes to 0, a scalar plan must **upsert the empty-input row**, not delete. The empty-input row is each aggregate column's `finalize(identity)` (`schema.finalizeFunction(cloneInitialValue(schema.initialValue))`), plus each decompose column's `combine` over those finals (avg → NULL). It must not use the arithmetic result: `sum`'s decode carries an absorbing count witness (`count: Infinity`, see `func/builtins/aggregate.ts` around line 266), so retracting the last row arithmetically finalizes `sum` to `0`, not NULL. Multiplicity 0 ⇔ no in-scope source row, so the identity is exact.

The reverse direction needs nothing special: `sum`'s `decode(NULL)` already returns the empty accumulator and `count`'s `decode(0)` returns 0, so the first insert after the source empties decodes the stored empty row correctly.

### Which scalar bodies take the delta path

Only bodies whose descriptor builds **and** is `retractionSafe` **and** has no tighten column (`!hasTighten`). Everything else returns `null` → floor, unchanged:

- `min`/`max` (tighten columns) and `sum` over a nullable column (not retraction-safe) would need a recompute on retraction, and recomputing the one group *is* a whole-source read. Admitting them would make an insert O(1) but would also bypass the row-threshold reject, which exists to stop exactly that whole-source read per write. Out of scope here; parked as `backlog/feat-mv-scalar-aggregate-adds-inserts-without-a-recompute`.
- A body without a `count(*)` (e.g. `select sum(v) from T`) fails the existing multiplicity-witness gate → floor. Same parked ticket.
- `having` on a scalar aggregate (can produce zero rows) is already refused by the descriptor's `hasFilterAboveAggregate` gate → floor.

### Builder

Replace the early `return null` in `buildAggregateResidualPlan` with a call to a new small function, e.g. `buildScalarDeltaAggregatePlan(ctx, mv, analyzed, tableRef, sourceBase, aggregate)`:

- Run the same aggregate-expression determinism hard reject the grouped path runs (factor the loop over `aggregate.aggregates` out so both share it — the arm-specific diagnostic should survive).
- `backingPkDefinition = resolveBackingPkColumns(...)`; if it is not empty, return `null` (a user-declared key on the maintained table — the floor handles it).
- `rootAttrs`, `sourceAttrToCol`, `producingByAttrId` built exactly as the grouped path does (factor out if it reads cleaner).
- `buildDeltaAggregateDescriptor(db, mv, analyzed, tableRef, [], [], [], rootAttrs, …)`. With no group columns, any non-aggregate output column already makes it return `undefined`. Return `null` unless `delta && delta.retractionSafe && !delta.hasTighten`.
- Mark the descriptor as scalar — add `readonly scalar: boolean` to `DeltaAggregateDescriptor` (doc: "no `group by`: the one backing row always exists; multiplicity 0 rewrites it to the empty-input values instead of deleting it"). Have `buildDeltaAggregateDescriptor` set it from `groupColumns.length === 0`, so the grouped call site needs no change.
- Residual: `compileResidual` cannot be used — `injectKeyFilterVariantsOnAll` returns `null` for an empty key. For an empty key the residual *is* the whole body, so compile it once with `compileWholeBodyScheduler(ctx, analyzed)` (via `compileOverSources` to also get the cost) and use it as `residualScheduler: { seek: scheduler }`. Also set the plan's `fullRebuildScheduler` to that same scheduler, and change `buildMaintenancePlan` to `boundedDelta.fullRebuildScheduler ??= compileWholeBodyScheduler(...)` so the body is not compiled twice. (A `Scheduler` is reusable: every run gets a fresh runtime context.)
- `sourceStats = estimateMaintenanceStats(...)`, `residualExecutionCost` = the whole-body cost. `chosenStrategy`: `selectMaintenanceStrategy(['delta-aggregate'], …)`. The residual is deliberately **not** in the sound set: for a scalar it is a whole-source read without the floor's threshold reject.
- Return the `'residual-recompute'` plan with `binding: { kind: 'group', groupColumns: [] }`, `bindColumns: []`, `backingPkSourceCols: []`, `bindParamPrefix: 'gk'`, `delta`.

Update the comment in `tryBuildBoundedDeltaArm` ("A scalar aggregate (no GROUP BY) falls to the floor") and the `buildAggregateResidualPlan` doc comment.

The residual scheduler is still needed even though the sound set excludes it: an OR FAIL per-row savepoint revert poisons the statement's delta accumulation (`poisonResidualDeltaAccumulations`), and the flush then runs the plain residual over the accumulated forward keys — here one empty key, whole-body read, one upserted row (`residualRowMatchesKey` with an empty key definition matches every row). The cold inline per-change path (no statement batch) does the same.

### Flush

In `computeDeltaAggregateOps`, where `mult === 0 || mult === 0n`: if `d.scalar`, overwrite `finals[i]` with each column's `finalize(identity)` and fall through to the normal row build and upsert (the decompose loop then combines the identity finals). Otherwise keep the delete. The host's value-identical skip suppresses a no-op upsert (e.g. empty → insert → delete in one statement). The retraction-fallback branch is unreachable for a scalar descriptor (it requires `!retractionSafe` or `hasTighten`); leave it as is.

### Docs

- `docs/mv-maintenance.md`: drop "a scalar aggregate" from the floor list (§ Full-rebuild floor, line ~83); in § `'residual-recompute'` / § Delta-aggregate fast path add a short "Scalar aggregates (no `group by`)" paragraph — empty group key, empty backing key, row never deleted (multiplicity 0 writes the empty-input row), only retraction-safe tighten-free bodies, everything else on the floor and why.
- `docs/materialized-views.md` line ~372: the limitations bullet lists "a scalar aggregate" as floor-only — narrow it to the scalar bodies that stay on the floor.

## Edge cases & interactions

- **Create over an empty source**: create-fill writes the empty-input row; the first insert decodes it (count 0, sum NULL → empty accumulator). Verified by the deterministic test below.
- **Delete the last source row**: multiplicity 0 → empty-input row upserted, `sum` NULL (not 0), `avg` NULL. Deterministic test below.
- **One statement inserting and deleting** (update moving a row in/out of the `where`, key-changing update, multi-row insert with a collision that aborts the statement): covered by the random-mutation equivalence suite.
- **Insert then delete of the same row in one transaction / rollback**: equivalence suite's in-transaction and post-rollback checks.
- **`where` in the body**: contributions are scoped by the descriptor's compiled predicate; equivalence suite shape.
- **`count(col)` over a nullable column beside `count(*)`**: `count` is `decodeExact` → retraction-safe; deterministic test with NULLs.
- **`sum` over a nullable column, `min`/`max`, no `count(*)`, `having`, an expression over aggregates (`count(*) + 1`)**: stay on the floor — routing pin below.
- **User-declared non-empty key on the maintained table**: builder returns `null` → floor. By inspection.
- **OR FAIL revert mid-statement**: poisoned delta → whole-body residual over the empty key. One test (new code path: a residual with no key filter).
- **MV over MV** (scalar count over another maintained table): the source is the producer's backing; the cascade delivers its row changes like any source. One deterministic test with a grouped producer.
- **Scalar MV as a producer**: its maintenance emits an update of the singleton row; consumers cascade normally. By inspection (same `BackingRowChange` path as grouped delta).
- **Degrade-to-rebuild**: the delta path bypasses it; on the poisoned path the single key never outweighs one rebuild. By inspection.
- **Store-backed backing** (`yarn test:store`): `scanEffective` with an empty `equalityPrefix` must return the singleton on the store host too. The floor already stores empty-key backings there; run `yarn test:store` once if time allows, else say so in the handoff.

## Tests

- `maintenance-equivalence.spec.ts`: a new `SCALAR_AGGREGATE_SHAPES` list run through `defineEquivalenceSuite` (random mutations incl. deletes that empty `src`, in-transaction and post-rollback). Shapes: `select count(*) as c, sum(a) as s from src`; `select count(*) as c, sum(a) as s, avg(a) as av from src`; `select count(*) as c from src where k > 5`. (`src.a` is NOT NULL by the engine's default column nullability, so `sum(a)` is retraction-safe.) The existing floor-zoo scalar shape (`count, sum, min, max`) must still route to `'full-rebuild'` — its routing pin stays as is.
- `delta-aggregate.spec.ts` routing pins: `select count(*) …` with no group by → `chosenStrategy === 'delta-aggregate'`; `sum` over a nullable column, `min`, and no-`count(*)` scalar bodies → `'full-rebuild'`.
- `delta-aggregate.spec.ts`, deterministic, each step compared with `assertEq` (live body): create over an empty `v integer null` source with `count(*), count(v), sum(w)` (w NOT NULL) → insert first row → insert a NULL-`v` row → delete all → expect `{0, 0, null}`; an `insert or fail` multi-row statement that fails mid-way; a scalar count over a grouped maintained table, writes to the base table.

## TODO

- Factor the aggregate determinism check (and, if cleaner, the attr/producing maps) out of `buildAggregateResidualPlan`.
- Add `buildScalarDeltaAggregatePlan`; route the no-`group by` case to it; update the `tryBuildBoundedDeltaArm` and builder comments.
- Add `scalar` to `DeltaAggregateDescriptor`, set it in `buildDeltaAggregateDescriptor`.
- `buildMaintenancePlan`: `fullRebuildScheduler ??=`.
- `computeDeltaAggregateOps`: empty-input row on multiplicity 0 for a scalar descriptor.
- Tests above; `yarn workspace @quereus/quereus test` and `yarn workspace @quereus/quereus lint`.
- Update `docs/mv-maintenance.md` and `docs/materialized-views.md`.
