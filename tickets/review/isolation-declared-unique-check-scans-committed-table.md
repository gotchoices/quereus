description: Under the isolation layer, a write to a table whose uniqueness rule is written in the table definition no longer reads the whole stored table to look for a duplicate: the layer asks the storage backend which of its own indexes enforces the rule and looks the duplicate up there. An update that changes none of a rule's columns now skips the duplicate check.
architecture: docs/design-isolation-layer.md#non-pk-unique-conflict-checkmergeduniqueconstraints
files:
  - packages/quereus/src/vtab/table.ts (`VirtualTable.getUniqueConstraintIndex?` — the hook and its contract)
  - packages/quereus/src/vtab/capabilities.ts (`IsolationCapableTable.getUniqueConstraintIndex?`)
  - packages/quereus/src/vtab/memory/layer/manager.ts (`MemoryTableManager.getUniqueConstraintIndex`)
  - packages/quereus/src/vtab/memory/table.ts (`MemoryTable.getUniqueConstraintIndex`, delegates)
  - packages/quereus-store/src/common/store-table-constraints.ts (`getUniqueConstraintIndex` → `findIndexForUniqueConstraint`)
  - packages/quereus-store/src/common/store-table-scan.ts (`resolveIndexFromIdxStr` now reads `materializedSchema`)
  - packages/quereus-store/src/common/store-module.ts (NEW `retireBackingForAttach`: detach-time index rebuild — see "Scope addition")
  - packages/quereus-store/src/common/backing-host.ts (header comment only)
  - packages/quereus-isolation/src/isolated-table.ts (`canSeekForConstraint`, `indexCoversExactly`, `committedRowOwesUniqueCheck`, the `update` case's committed-only branch)
  - packages/quereus-isolation/test/isolation-layer.spec.ts (row-count test ~line 7240; gate test right after it)
  - packages/quereus-store/test/isolated-store.spec.ts (describe "committed-side UNIQUE check seeks the enforcing index")
  - packages/quereus-store/test/mv-store-backing.spec.ts (last describe: detach rebuild)
  - docs/design-isolation-layer.md, docs/store.md (§ Secondary Indexes), docs/materialized-views.md (§ DROP MAINTAINED), docs/mv-constraints.md (detach guarantee)
----
# Review: isolation finds a committed duplicate through the backend's own index for a declared uniqueness rule

## What was built

**The hook.** `VirtualTable.getUniqueConstraintIndex?(uc)` (and the same on `IsolationCapableTable`) returns the secondary index the module maintains that enforces `uc`, or undefined. Contract (doc comment in `vtab/table.ts`): key columns exactly `uc.columns` in any order; holds every in-scope stored row; an equality seek returns every row equal under the enforcement collation; `query()` resolves its name even when the engine-facing schema doesn't list it. Presence of the method is the capability.

- **Memory**: `MemoryTableManager.getUniqueConstraintIndex` runs the existing `findIndexForConstraint(committed layer, uc, allowMvCovering=false)` and returns the `tableSchema.indexes` entry with the exact-case `MemoryIndex.name` (memory's scan resolves index names case-sensitively and raises INTERNAL for an unknown one).
- **Store**: `getUniqueConstraintIndex` returns the existing `findIndexForUniqueConstraint(uc)`. `resolveIndexFromIdxStr` now resolves against `materializedSchema.indexes` (engine-facing list + hidden `_uc_*`; `withImplicitUniqueIndexes` never adds a name already present, so planner-emitted names resolve as before). The access planner (`store-module-access-plan.ts`) still reads the engine-facing `tableInfo.indexes`; audited — no other name-resolving read of `tableSchema.indexes` in the scan path.
- **Isolation**: `canSeekForConstraint` — derived rules unchanged; any other rule asks `underlyingTable.getUniqueConstraintIndex?.(uc)`. Both arms then pass a new `indexCoversExactly(index, uc.columns)` guard and the existing per-column collation test.

**The update gate.** In `update`'s branch for a row with no overlay entry, a same-PK update runs the merged UNIQUE check only when `committedRowOwesUniqueCheck` says so: no non-PK UNIQUE → skip (no lookup); committed row missing → check; otherwise `uniqueColumnsChanged(committedRow, newRow)` (shared engine gate, includes partial-predicate columns). PK-changing updates always check.

## Scope addition the reviewer should weigh: store detach rebuilds index stores

`yarn test:store` failed `51.9-maintained-table-secondary-unique.sqllogic:201` (insert a duplicate after `alter table mt drop maintained` — expected UNIQUE error, got success). Root cause is pre-existing: `StoreBackingHost` writes a maintained table's derived rows to the **data store only**, so its index stores (hidden `_uc_*` and explicit indexes) lack them. The isolation full scan had masked it; the plain `StoreModule` already admitted that duplicate at HEAD (reproduced), and an explicit-index read on a store maintained table misses derived rows (reproduced: `select id from mt where k = 'y'` → `[]`).

Because user DML never targets a maintained table, detach is the only point where such a table reaches the isolation write path or the store's own UNIQUE seek. So I added `StoreModule.retireBackingForAttach`: `ddlCommitPendingOps()` then the existing `rebuildSecondaryIndexes(…, table.getMaterializedSchema(), …, skipDuplicateCheck=true)`. IsolationModule already forwards this hook when the underlying has it (and then evicts its memoized underlying handle). Effects to judge:

- Store `drop maintained` is no longer catalog-only: it commits the store module's pending ops (the store already declares `ddlTransactionality: 'auto-commit'`) and costs O(rows × indexes).
- It fixes the plain-store duplicate admission after detach and index reads after detach.
- The still-maintained index-read gap is filed as `tickets/fix/store-backing-host-skips-secondary-indexes.md` (repro verified). Once that lands, the detach rebuild is redundant (a `NOTE:` at the method says so).

Alternative I rejected: have the store's hook always decline. It keeps the suite green but leaves the store on the full scan (39–51 ms/insert at 8,000 rows in the original report) and leaves the plain-store bug.

## Deviations from the plan, for review

- **`indexCoversExactly` guard** (not in the plan). Memory's resolver has a defence-in-depth arm for a pre-guard catalog where a named rule adopts an index on *other* columns; seeking that would bind the wrong columns and miss duplicates. The guard costs one small loop and declines to the full scan. It also runs on the derived arm (always true there).
- **Gate `NOTE:` wording.** The plan's scenario ("another connection commits a value colliding with a row this transaction staged earlier; an ungated update of an unrelated row would report it") does not match the code: the merged check only looks for duplicates of the updated row's values. The real consequence: the commit flush writes trusted, so two connections can each commit one side of a duplicate; an ungated update of an unrelated column of one of those rows would report it, the gated one does not. That is what the `NOTE:` and the design doc say.
- Updated `findUnderlyingUniqueConflict`'s neighbour docs only through `canSeekForConstraint`; `filter-info.ts` unchanged as planned.

## Tests added or changed

- `isolation-layer.spec.ts` — "a UNIQUE seeks O(matches) underlying rows — index-derived or declared, collated or not; a module without the hook scans": old table-level negative control became seek arm 3 (column-level `Email text unique`, 100 committed rows, ≤5 rows yielded, mixed-case name exercises exact-case resolution) plus a duplicate-rejected assertion through the seek; new negative control: a counting module whose proxy hides `getUniqueConstraintIndex` must yield ≥100 rows.
- `isolation-layer.spec.ts` — "the same-key update gate on committed-only rows…": an unconstrained-column update passes; moving `u` onto a committed value (committed-only target, collision found by Phase 2) is rejected; flipping a partial rule's predicate column (`active = 1`, `u` unchanged) is rejected. Pins the gate's branches; it does not assert the check was skipped (behaviour-identical).
- `isolated-store.spec.ts` — three arms (column-level UNIQUE, table-level `unique (a, b)`, `create unique index`) over 200 committed rows: data-store `iterateEntryCount` ≤5 during one insert, and a duplicate is rejected. Verified the counter catches degradation: with `resolveIndexFromIdxStr` temporarily reverted, both declared arms fail (index-derived passes either way). Absorbs the deleted backlog `debt-iso-store-unique-seek-rowcount`.
- `mv-store-backing.spec.ts` — plain StoreModule: after `drop maintained`, a duplicate of a derived row is rejected and an explicit index finds a row written by row-time maintenance. Fails without `retireBackingForAttach` (verified by renaming the method).

## Validation

- `tsc -b tsconfig.build.json`: clean. `yarn workspace @quereus/quereus run lint`: clean. Isolation and store `typecheck` (incl. test files): clean.
- `yarn test`: all green (quereus 11205 passing / 23 pending; isolation 461; store 2020 → 2021 after the detach test; sync, coordinator, etc. green).
- `yarn test:store`: 11198 passing / 30 pending, 0 failing (after the detach rebuild; 1 failing before it, see above).
- Timing (ms per insert, 100 single-row inserts in one transaction, C committed rows, C = 500 / 2,000 / 8,000):
  - memory, declared rule: 0.43 / 0.64 / 0.56 (baseline 1.7 / 8.8 / 32.0); index-derived 0.53 / 0.61 / 0.40; no rule 0.24 / 0.26 / 0.23.
  - store, declared rule: 0.56 / 0.76 / 1.28; index-derived 0.44 / 0.70 / 1.27; no rule 0.19 / 0.25 / 0.17.
  - The store's seek arms still grow mildly with C (about 3× for 16× rows), declared and index-derived alike, so it is not specific to this change. Not investigated.

## Known gaps

- Partial rules, named rules, reused user indexes, collation-mismatched user indexes, collation-blind types and stale schemas are covered by inspection only (see the plan's edge-case list; the backends' resolvers already handled each).
- Under the store, a stale `uc` object (schema changed since the isolation table was connected) fails the predicate-identity match for a partial rule and falls back to the full scan: correct, slower.
