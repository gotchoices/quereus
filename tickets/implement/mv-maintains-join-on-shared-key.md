description: A maintained join, left join, exists or not-exists between two tables keyed by the same columns is rebuilt in full on every write, though a write at one key can only change that key's output row; add a maintenance arm that recomputes just that key.
architecture: docs/mv-maintenance.md#join-residual-11-innercross-join-shape
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts (`tryBuildBoundedDeltaArm`, `buildJoinResidualPlan`, `compileResidual`), packages/quereus/src/planner/analysis/key-filter.ts (`injectKeyFilterVariants`), packages/quereus/src/core/database-materialized-views-plans.ts (`MaintenancePlan`, `ResidualMaintenancePlan`, `ForwardResidualPlan`, `JoinResidualPlan`), packages/quereus/src/core/database-materialized-views-apply.ts (`collectForwardResidualKeys`, `applyForwardResidual`, `accumulateResidualKeys`, `computeResidualBatchOps`), packages/quereus/src/core/database-materialized-views-analysis.ts (`planSourceBases`), packages/quereus/src/core/database-materialized-views.ts (`applyMaintenancePlan`), packages/quereus/src/planner/rules/join/equi-pair-extractor.ts (`extractEquiPairs`), packages/quereus/src/planner/util/fd-utils.ts (`isUnique`), packages/quereus/test/incremental/maintenance-equivalence.spec.ts, docs/mv-maintenance.md, docs/materialized-views.md, docs/incremental-maintenance.md
----

# Maintain a join of two tables on their shared key

Reported from SiteCAD (its ticket `quereus-maintains-a-join-of-two-tables-on-their-shared-key`; one of three Quereus changes its tag view needs, with `feat-mv-maintains-scalar-aggregate` and `feat-mv-maintains-join-that-drops-unmatched-rows`, both separate tickets, no ordering between them).

## The need

```sql
-- entities none of whose tags another entity carries (anti-join)
Loose     = select e.entity_id from EntityTagN e
            where not exists (select 1 from EntitySharedN s where s.entity_id = e.entity_id)
-- inner join, no declared foreign key
LooseRows = select l.entity_id, tag_sort_key(e.name) as sort_key, e.sibling_order
            from Loose l join Entity e on e.id = l.entity_id
```

`EntityTagN` and `EntitySharedN` are maintained `group by entity_id` counts (so their backing primary key is `entity_id`); `Entity` is keyed by `id`. Today `buildJoinResidualPlan` accepts only an inner/cross join proven one-to-one by a declared not-null foreign key, so both bodies fall to the full-rebuild floor (whole-body re-evaluation per writing statement).

Verified against the built tree (2026-12-07): each of these bodies registers as `'full-rebuild'` today, and the analysis plan (`optimizeForAnalysis` with `join-predicate-pushdown` disabled, as `buildMaintenancePlan` builds it) has the shape `Project → [Filter →] Join → (Retrieve → TableReference T, Retrieve → TableReference P, ON condition)`:

- `select t.id from t where not exists (select 1 from p where p.id = t.id)` → a logical `JoinNode` of type `'anti'` (subquery decorrelation runs during analysis); output key `[t.id]`.
- `select t.id, t.a, p.b from t left join p on p.id = t.id` → `'left'`; key `[t.id]`.
- `select t.id, t.a from t left join p on p.id = t.id where p.id is null` → `Filter` over `'left'`.
- `select t.id, t.a, p.b from t join p on p.id = t.id` → `'inner'`.
- composite: `c2a (x, y) pk(x, y)` joined to `c2b pk(y, x)` on both columns → `'inner'`, key `[x, y]`.

## Design

### Why it is sound

Let the join equate columns `A` of the left input `L` with columns `B` of the right input `R` (as equi-pairs from the `ON` condition), and let the backing primary key be `K`. When every backing-key column is one side of an equi-pair, the paired columns on `L` form a unique key of `L`, and the paired columns on `R` form a unique key of `R`, then for every key value `x`, the output rows at `x` depend only on `L`'s row at `x` and `R`'s row at `x`. The join can match `L[x]` only with `R[x]`; any other `ON` conjunct or `WHERE` term reads only those two rows. This holds for inner, left, right, semi (`exists`) and anti (`not exists`, or `left join … where r.k is null`) joins.

So a write to either source at key `x` (the old and new image's keys) is maintained by recomputing the body with `L.key = :x` and `R.key = :x` injected on both table references, then applying the same keyed diff as the forward residual: upsert the returned row, or delete key `x` when the recompute returns nothing. That is the existing `computeForwardResidualOps`, unchanged. Cost per changed key: one residual run that seeks both sources.

### New plan kind `'shared-key-join'`

Add to `database-materialized-views-plans.ts`:

```ts
/** The read-side columns one source contributes to a shared-key forward key. */
export interface ForwardKeySide {
	/** Source-column indices bound to `pk0…` in the residual, in backing-PK order. */
	readonly bindColumns: readonly number[];
	/** Source column supplying each backing-PK column, in backing-PK order. */
	readonly backingPkSourceCols: readonly number[];
}

export interface SharedKeyJoinPlan extends MaintenancePlanCommon, ForwardResidualPlan, ResidualArmCommon {
	readonly kind: 'shared-key-join';
	binding: BindingMode;              // { kind: 'row', keyColumns: left bindColumns }
	bindParamPrefix: 'pk';
	/** Lowercased schema.table of the right input. `sourceBase` is the left input. */
	lookupBase: string;
	/** How a right-input write derives its forward key. The left input's side is the
	 *  plan's own `bindColumns` / `backingPkSourceCols` (ForwardResidualPlan). */
	lookupSide: ForwardKeySide;
}
```

Add it to `MaintenancePlan` and `ResidualMaintenancePlan` (and fix those types' doc comments that count arms). `chosenStrategy` stays `'residual-recompute'` (as `'join-residual'` does). `residualScheduler` is the one residual with the key filter injected on both references.

A separate kind, not a variant of `'join-residual'`: that arm's right side is a set-valued reverse residual with an optional membership pass; this arm has no reverse residual at all, both sides drive the same forward kernel. Reusing `JoinResidualPlan` would leave its required `lookupResidualScheduler` meaningless here.

### Builder: `buildSharedKeyJoinPlan(ctx, mv, analyzed, tableRefs)` in `database-materialized-views-plan-builders.ts`

Called from `tryBuildBoundedDeltaArm` in the `containsAnyJoin` branch, **before** `buildJoinResidualPlan`: `return buildSharedKeyJoinPlan(…) ?? buildJoinResidualPlan(…)`. Shared-key is tried first because, when both apply (an inner join whose foreign key is also both tables' primary key), it is cheaper on the right side: one key recompute instead of a reverse residual plus membership pass.

Gates, in order; each mismatch returns `null` (so the caller tries `buildJoinResidualPlan`, then the floor):

- exactly two table references with distinct bases (a self-join returns `null`); exactly one join node (`countJoins(analyzed) === 1`); no aggregate (`findAggregate`).
- locate the join node; it must be a logical `JoinNode` (instance check). Join type `inner`, `left`, `right`, `semi` or `anti`; `full` and `cross` return `null` (a cross join has no `ON` equi-pairs; a comma join whose equality sits in the `WHERE` therefore floors — leave a `NOTE:` tripwire at the gate: "if comma-join bodies matter, also read equi-pairs from a Filter directly above an inner/cross join").
- `extractEquiPairs(join.condition, leftAttrIds, rightAttrIds)` with the join's left/right input attribute ids; `null` → return `null`.
- resolve each pair's left attr to a source column of the left table reference and its right attr to a source column of the right table reference with `resolveTransitiveSourceCol` (per-ref attr→col maps, built the way `buildJoinResidualPlan` builds `refInfos`). Identify which table reference is the left input and which the right by resolving through the pairs, not by `tableRefs` order. Drop a pair that does not resolve on both sides.
- per accepted pair, require `collationsMatch` and identical logical types on the two columns (compare `getType().logicalType`); otherwise drop the pair (it may still act as a residual condition, it just cannot serve as a key pair). The collation must also not be coarser than either side's key enforcement collation — use `collationRefines` the way `equalityRefinesKey` does in `planner/rules/join/index-nested-loop.ts`.
- **preserved sides**: inner → both; left, semi, anti → left only; right → right only.
- map each backing-PK column (`resolveBackingPkColumns(backing, …)`, the root attribute at `d.index`) through `resolveTransitiveSourceCol` to a source column on a **preserved** side, then to the accepted pair containing that column. Every backing-PK column must land on a distinct pair; otherwise `null`. This yields, in backing-PK order, `leftKeyCols[i]` and `rightKeyCols[i]`.
- `isUnique(leftKeyCols, leftTableRef)` and `isUnique(rightKeyCols, rightTableRef)` (a `TableReferenceNode`'s output columns are its source columns). `keysOf` on a table reference already reports the primary key plus non-partial UNIQUE constraints whose columns are all NOT NULL and whose enforcement collation covers the declared one (`planner/type-utils.ts`), which is exactly the "primary key or unique not-null key" the need asks for.
- determinism: factor the projection determinism loop out of `buildJoinResidualPlan` into a shared helper and call it from both builders (a non-deterministic projection is a hard reject, `cannotMaterialize`); a non-deterministic `WHERE` (`bodyWhereIsNonDeterministic`) returns `null`, as in `buildJoinResidualPlan`.
- compile the residual with the key filter on **both** references (next section). `null` → return `null`.
- cost gate: same as `buildJoinResidualPlan` (`estimateMaintenanceStats` on the left source's schema, `residualExecutionCost` = the compiled seek residual's cost, `selectMaintenanceStrategy(['residual-recompute'], …)`, internal error if anything else is chosen).

Plan fields: `sourceBase` = left base, `bindColumns` = `leftKeyCols`, `backingPkSourceCols` = `leftKeyCols` (the backing-PK order is the key order), `lookupBase` = right base, `lookupSide = { bindColumns: rightKeyCols, backingPkSourceCols: rightKeyCols }`, `bindParamPrefix: 'pk'`, `binding: { kind: 'row', keyColumns: leftKeyCols }`. `buildMaintenancePlan` already attaches `fullRebuildScheduler` (the degrade-to-rebuild escape) to every non-inverse-projection, non-floor arm; nothing to add.

On a right join the left side is not preserved, so a backing key can map only onto right columns; the pair mapping still yields both column lists, and the left table's row at `x` is still the only left row that can match. No special case.

### Multi-target key-filter injection (`planner/analysis/key-filter.ts`)

Add `injectKeyFilterVariantsOnAll(block, targets: ReadonlyArray<{ relationKey: string; keyColumns: readonly number[] }>, paramPrefix)`: the seek form injects plain `col = :pk_i` on every target in turn (the i-th key column of every target binds the same `pk{i}`); the null-key form exists iff any target's key reads nullable and injects the NULL-safe predicate on every target. Return `null` if any target is not found. Leave `injectKeyFilterVariants` as the one-target wrapper so assertions and the other arms are untouched. Give `compileResidual` a sibling (or a targets-array parameter) that compiles both forms through `compileOverSources`.

Why both references: injecting on the left only would leave the right input's access to the optimizer's join choice; injecting on both makes each side a key seek regardless. The filter on the right reference sits below the join, which is sound for every admitted join type because the right row at `x` is the only right row that could match.

NULL key components (a maintained group-by source's key column can read nullable): the null-key form selects each side's NULL-keyed row, and the join's own `ON` equality never matches NULL, so the recompute returns exactly what the full body returns at that key (no output for inner; the left row unmatched for left/anti).

### Dispatch and accumulation (`database-materialized-views-apply.ts`, manager)

- `collectForwardResidualKeys(plan, change, into, side: ForwardKeySide = plan)`: read `side.backingPkSourceCols` and `side.bindColumns` from the changed row instead of the plan's. Dedup stays on `canonKeyValues(keyVals)`, so a statement writing both sources at the same key recomputes it once.
- `applyForwardResidual` gains the same optional `side` and passes it through.
- `accumulateResidualKeys`: `case 'shared-key-join'` → `collectForwardResidualKeys(plan, change, entry.forward, changedBase === plan.sourceBase ? plan : plan.lookupSide)`.
- `computeResidualBatchOps`: no change. Its default path runs `computeForwardResidualOps` over `entry.forward`; the `entry.lookup` branch is gated on `'join-residual'`.
- `applyMaintenancePlan` (manager, `database-materialized-views.ts`): `case 'shared-key-join'` → the cold path, `applyForwardResidual(ctx, plan, change, cache, changedBase === plan.sourceBase ? plan : plan.lookupSide)`. The `never` exhaustiveness check will flag a missed site.
- `planSourceBases`: index a `'shared-key-join'` plan under both `sourceBase` and `lookupBase`.

### Docs

- `docs/mv-maintenance.md`: add a fifth bounded-delta shape "**5. Shared-key join**" to the list under *Maintenance strategy* (change "The four bounded-delta shapes" accordingly, and remove "an outer join" from the list of bodies that fall to the floor; say instead that an outer join **not** on a shared key does); add a `### 'shared-key-join'` arm section after `'join-residual'` with the soundness argument above, the per-op table (insert / delete / update → affected keys OLD ∪ NEW from whichever side was written → recompute → upsert or delete), and the both-references injection; update "Five arms are wired" in *Maintenance (row-time, per-statement)*; state in the `'join-residual'` section that a body matching both arms takes the shared-key arm.
- `docs/materialized-views.md` line ~296 ("Five arms are wired …") and `docs/incremental-maintenance.md` (~line 59, the arm list) — add the new arm.

## Edge cases & interactions

- **Key-changing update on either side** (old key ≠ new key): both keys recompute; the old key's recompute returns nothing → deleted. Covered by the equivalence property test (random key updates on both sources).
- **Right-side row deleted while the left row stays**: anti-join output row appears, left join's right columns go NULL, inner join row disappears. Property test, plus one named deterministic step per join type.
- **One statement writing both sources at the same key and at different keys**: both writes land in the same `entry.forward` map, deduped when the canonical values match; when they do not (collation-equal, byte-different text) two recomputes of the same live state produce identical upserts and the host suppresses the second. The natural single statement that writes both sources is the MV-over-MV cascade: one write to the tag source changes both group-by count MVs, which are both sources of the `not exists` MV. Covered by the SiteCAD cascade test (one statement inserting tags for two entities, one at a key the other count MV also changes, one not).
- **Composite key declared in a different column order on the two sources** (and a backing PK in a third order): `leftKeyCols` / `rightKeyCols` are built in backing-PK order through the pairs. Deterministic test.
- **Extra `ON` conjuncts** (a non-key equality, or any deterministic predicate over the two rows): kept in the residual, no effect on the key mapping. Verified by inspection.
- **`WHERE` over either side** (including `left join … where r.k is null`): evaluated inside the per-key recompute; nothing special. Property test includes the `is null` anti form.
- **NULL key components** on a nullable key column (maintained group-by sources): null-key form on both references. Property test over a source with a nullable key, or the SiteCAD cascade case below.
- **Backing PK larger than the shared key** (a maintained table declared with an explicit wider primary key): a backing-PK column lands on no pair → `null` → floor. Inspection.
- **Backing PK resolving to the null-extended side** of an outer join: not a preserved side → `null`. Inspection (`keysOf` would not offer it anyway).
- **Mismatched collations or logical types on a key pair**, a join key that is not unique on one side, a self-join, a full outer join, a cross join, an aggregate over the join → floor or `'join-residual'` as today. The existing `full-rebuild floor, outer/left join` suite (`t.fk = p.id`, `fk` not a key of `t`) must still report `'full-rebuild'`; the existing 1:1 inner-join suites (`t.fk = p.id`) must still report `'join-residual'`. No new test.
- **Body matching both arms** (inner join on both primary keys with a foreign key): takes `'shared-key-join'`. Covered by the plan-kind selection test.
- **MV-over-MV**: either source may be a maintained table; the cascade routes its backing changes through `maintainRowTime` with that backing's base, which `planSourceBases` now indexes. Covered by the SiteCAD cascade test.
- **Degrade-to-rebuild, `OR FAIL` flush, REPLACE-eviction cold path**: all generic over residual arms (`fullRebuildScheduler`, `flushDeferredMaintenance`, `applyMaintenancePlan`); verified by inspection that the new kind reaches each.
- **Schema change on a source** that removes the key a side rested on (e.g. `drop constraint` of a UNIQUE): `docs/mv-schema-change.md` recompiles dependents in place and re-runs arm selection, so the MV moves to the floor. Inspection.
- **Read-side rewrite** (`matchJoinFragmentToMv`) proves its own one-to-one join independently of the maintenance arm; unaffected. Inspection.
- `test/announced-result-types.spec.ts:331-339` creates `select a.id, b.x + 1 as y from a left join b on b.id = a.id`, which will now take this arm; run it to confirm the announced types are unchanged.

## Tests

In `packages/quereus/test/incremental/maintenance-equivalence.spec.ts`, following the existing `1:1 inner-join shape` suite's structure (fast-check mutations, assert `read(MV) == evaluate(body)` after each step and after rollback):

- **One property suite, table-driven over the join forms**: inner, left, anti (`not exists`), anti (`left join … where p.id is null`), semi (`exists`). Tables `t (id integer primary key, a text)` and `p (id integer primary key, b text)` over a small key domain (1..5); mutations insert / update payload / update key / delete on both `t` and `p`. Each case also asserts the plan registered as `'shared-key-join'`.
- **Composite key, different declaration order**: `c2a (x, y, …, primary key (x, y))`, `c2b (y, x, …, primary key (y, x))`, inner join on both columns, select listing `y` before `x`; a short deterministic sequence including a key-changing update on each side.
- **The SiteCAD cascade**: `EntityTag`-like source → two `group by entity_id` count MVs → the `not exists` MV over them → the inner join of that MV with an `Entity` table. Assert both join MVs register as `'shared-key-join'` and equal their bodies after: an entity gaining its first shared tag, losing its last, and the entity row being deleted while its tags remain.

No separate unit test for the key-filter helper or the dispatch wiring; the equivalence suites exercise both.

## TODO

- Add `ForwardKeySide`, `SharedKeyJoinPlan`; extend `MaintenancePlan` and `ResidualMaintenancePlan`; update their doc comments.
- Add `injectKeyFilterVariantsOnAll` in `key-filter.ts` (keep the one-target function as a wrapper) and a both-references compile helper beside `compileResidual`.
- Factor the projection determinism check out of `buildJoinResidualPlan`; write `buildSharedKeyJoinPlan`; route it ahead of `buildJoinResidualPlan` in `tryBuildBoundedDeltaArm`; add the comma-join `NOTE:` tripwire.
- Thread the `side` parameter through `collectForwardResidualKeys` / `applyForwardResidual`; add the `'shared-key-join'` cases in `accumulateResidualKeys`, `applyMaintenancePlan` and `planSourceBases`.
- Add the three test groups above.
- Update `docs/mv-maintenance.md`, `docs/materialized-views.md`, `docs/incremental-maintenance.md`.
- Run `yarn workspace @quereus/quereus test` and `yarn workspace @quereus/quereus lint`; confirm `announced-result-types.spec.ts` and the existing join / floor suites in `maintenance-equivalence.spec.ts` still pass.
