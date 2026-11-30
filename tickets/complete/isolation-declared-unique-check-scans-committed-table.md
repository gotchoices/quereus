description: Under the isolation layer, a write to a table whose uniqueness rule is written in the table definition no longer reads the whole stored table to look for a duplicate: the layer asks the storage backend which of its own indexes enforces the rule and looks the duplicate up there. An update that changes none of a rule's columns skips the duplicate check.
architecture: docs/design-isolation-layer.md#non-pk-unique-conflict-checkmergeduniqueconstraints
files:
  - packages/quereus/src/vtab/table.ts (`VirtualTable.getUniqueConstraintIndex?`: the hook and its contract)
  - packages/quereus/src/vtab/capabilities.ts (`IsolationCapableTable.getUniqueConstraintIndex?`)
  - packages/quereus/src/vtab/module.ts (`retireBackingForAttach` contract doc)
  - packages/quereus/src/vtab/memory/layer/manager.ts, packages/quereus/src/vtab/memory/table.ts (`getUniqueConstraintIndex`)
  - packages/quereus-store/src/common/store-table-constraints.ts (`getUniqueConstraintIndex` → `findIndexForUniqueConstraint`)
  - packages/quereus-store/src/common/store-table-scan.ts (`resolveIndexFromIdxStr` reads `materializedSchema`)
  - packages/quereus-store/src/common/store-module.ts (`retireBackingForAttach`: detach-time index rebuild)
  - packages/quereus-isolation/src/isolated-table.ts (`canSeekForConstraint`, `indexCoversExactly`, `committedRowOwesUniqueCheck`, `writeUncheckedCommittedRow`)
  - packages/quereus-isolation/test/isolation-layer.spec.ts, packages/quereus-store/test/isolated-store.spec.ts, packages/quereus-store/test/mv-store-backing.spec.ts
  - docs/design-isolation-layer.md, docs/store.md, docs/materialized-views.md, docs/mv-constraints.md
----
# Complete: isolation finds a committed duplicate through the backend's own index for a declared uniqueness rule

## What shipped

- **The hook.** `VirtualTable.getUniqueConstraintIndex?(uc)` returns the secondary index the module maintains that enforces `uc`. Contract: key columns exactly `uc.columns`; holds every in-scope stored row; an equality seek returns every row equal under the enforcement collation; `query()` resolves the name even when the engine-facing schema doesn't list it. Memory answers through `findIndexForConstraint` (no covering materialized view). The store answers through `findIndexForUniqueConstraint` and now resolves seek index names against its materialized schema, so the hidden `_uc_*` is read through its own index store.
- **Isolation.** `canSeekForConstraint` uses the index-derived index or the module's answer, then the `indexCoversExactly` and collation guards; with no hook it does the full scan.
- **Same-key update gate.** A same-PK update of a committed-only row runs the merged UNIQUE check only when a UNIQUE column or a partial rule's predicate column changed (`committedRowOwesUniqueCheck`).
- **Store detach rebuild.** `StoreModule.retireBackingForAttach` commits pending ops and rebuilds every index store of a maintained table at `drop maintained`. The backing host writes the data store only, so before this rebuild a detached table admitted duplicates and missed rows on index reads. The gap while the table is still maintained is `fix/store-backing-host-skips-secondary-indexes`.

Measured by the implementer (ms per insert at 500 / 2,000 / 8,000 committed rows): memory, declared rule 0.43 / 0.64 / 0.56 (was 1.7 / 8.8 / 32.0); store 0.56 / 0.76 / 1.28.

## Review findings

**Read first:** the `ticket(implement): isolation-declared-unique-check-scans-committed-table` diff, then each touched file around the change: the memory and store resolvers, `rebuildSecondaryIndexes`, the engine's `runDropMaintained`, the isolation module's forwarding of `retireBackingForAttach`, `makeSecondaryIndexEqSeekFilter`, and the sync store adapter.

**Major, fixed in this pass: the update gate let the overlay resolve a REPLACE itself, reviving a deleted row.** A gated committed-only row still enters the overlay, and the overlay is a memory table that enforces UNIQUE over the rows this transaction staged. A collision is reachable: connection A stages `update t set u = 10 where id = 5`, connection B commits row 2 with `u = 10`, then A runs `update or replace t set v = 'x' where id = 2`. Before the fix the overlay's own REPLACE physically deleted staged row 5. Row 5 was reported as evicted, so the executor ran its delete pipeline, yet the committed row 5 (`u = 5`) came back in the merged view and would survive the commit. Under ABORT the error named the internal table (`UNIQUE constraint failed: _overlay_t_2 (u)`) and `existingRow` carried the tombstone column. Reproduced (repro verified), then fixed: `writeUncheckedCommittedRow` writes the gated row under ABORT, and on a UNIQUE violation runs the full merged check (which reports, ignores or tombstones under the statement's OR) before retrying the write. Regression test: "a gated update colliding with a row staged before another connection committed its value resolves through the merged check". It fails with the old write path and passes with the new one. The handoff had said the plan's version of this scenario did not match the code. It does match: the merged check's first phase scans the overlay for the updated row's values. The gate's `NOTE:` and the design doc now describe this fallback.

**Checked, no change needed:**
- Seek soundness. `makeSecondaryIndexEqSeekFilter` binds each value by index column, so `indexCoversExactly` accepting any column order is safe. The descriptor's `unique: true` on a possibly non-unique reused index only feeds statistics (`equalitySeekKeyColumns`, memory's `isUniqueIndex`); no `query()` stops early on it.
- Store detach rebuild. `rebuildSecondaryIndexes` clears each index store before rebuilding, so stale entries from a `create index` made before maintenance writes are removed too. `ddlCommitPendingOps` runs first, as the method's `NOTE:` requires. Isolation's forwarder evicts its memoized underlying state afterwards. If the rebuild throws, the catalog has already been detached; that matches the store's other DDL-committing rewrites, so I left it.
- Other store write paths that could leave index stores incomplete, which the new seek would now expose: sync apply goes through `applyExternalRowChanges`, which maintains indexes. The maintained-table host is the only known gap, and it is ticketed.
- `resolveIndexFromIdxStr` reading the materialized schema: `withImplicitUniqueIndexes` never adds a name already present, and the access planner still reads the engine-facing list, so user queries never pick a hidden index.
- Memory hook. It returns the exact-case `tableSchema.indexes` entry, and the declared-rule seek test covers that resolution.

**Docs:** `vtab/module.ts`'s `retireBackingForAttach` doc said single-storage modules omit the hook, which the store now contradicts. Updated to say a module also repairs storage the derivation left incomplete. `design-isolation-layer.md` gate paragraph extended (above). store.md, materialized-views.md and mv-constraints.md match the code.

**Tests:** kept the implementer's tests. Each pins a contract with real branching (seek vs scan per arm, with a negative control; gate branches; store data-store iteration count, shown by the implementer to fail when the name resolution is reverted; detach rebuild). Added the one regression test above.

**Tripwires:** none new. The store's seek arms still grow mildly with row count (about 3× for 16× rows, index-derived arm included), so it is not specific to this change. Not investigated; the implementer noted it in the handoff.

**Size debt:** `isolated-table.ts` is 2,403 lines (`wc -l`). Already tracked in `backlog/debt-oversized-source-files`; I updated its measurement there.

**Not covered:** partial rules, named rules, reused or collation-mismatched user indexes and stale schemas through the new hook are verified by inspection of the backends' existing resolvers only, as the handoff said.

## Validation

- `tsc -b tsconfig.build.json` clean. It must be run from `C:\projects\quereus`: run from `C:\Projects\Quereus`, plugin-loader hits the TS1149 path-casing error described in AGENTS.md, an environment problem unrelated to this change. `yarn workspace @quereus/quereus run lint` clean; isolation `typecheck` clean.
- Isolation 462 passing; store 2021 passing; `yarn test:store` 11198 passing / 30 pending / 0 failing. The quereus package's own suite was not re-run: my only change there is a doc comment, and the implementer ran it green.
