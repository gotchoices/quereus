description: Turning an existing table into a maintained one, and refreshing one whose shape changed, now stop on or apply the foreign keys of other tables that reference it before anything is committed, and record the change for assertions and watchers, the same as every other maintenance write.
architecture: docs/mv-constraints.md
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`attachMaintainedDerivation`: enforcement after the bulk scan, the attach savepoint, `linkAndPropagateAttach`; `rebuildBacking`: enforcement before `commitEarly`)
  - packages/quereus/src/runtime/emit/materialized-view.ts (`rebuildAndPropagate` → `_propagateBulkWriteChanges`)
  - packages/quereus/src/core/database-materialized-views.ts (`enforceParentSideActions`, `recordAndCascade`, `propagateBulkWriteChanges`)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`enforceParentSideReferentialActions` takes parent schema + name)
  - packages/quereus/src/core/database.ts (`_enforceParentSideActions`, `_propagateBulkWriteChanges`)
  - packages/quereus/test/runtime/maintained-parent-fk.spec.ts (`whole-table writers enforce before anything commits`)
  - packages/quereus/test/maintained-table-attach-detach.spec.ts (`captureDispatch`)
  - docs/mv-constraints.md, docs/materialized-views.md, docs/incremental-maintenance.md, docs/module-capabilities.md
----
## What was built

Two statements rewrite a maintained table wholesale with one `'replace-all'` reconcile: `alter table m set maintained as …` (attach / re-attach, and the fill behind `create table … maintained as`) and `refresh materialized view m`. Both now run parent-side referential enforcement over the reconcile's realized diff (RESTRICT walk, then CASCADE / SET NULL / SET DEFAULT; with `foreign_keys` off, the inbound keys the diff can orphan are marked unverified) right after the bulk constraint scan and before any early commit. Recording in the change log and the cascade to maintained tables built on `m` run afterwards, once the final plan is registered (`propagateBulkWriteChanges`, formerly `propagateRefreshChanges`).

Before: the attach ran no parent-side work and recorded nothing, so a referenced row was deleted silently and the key stayed verified. The refresh reshape arm enforced only after its early commit, so a RESTRICT failure left the deletes committed.

Behaviour change: the attach now records its diff, so an assertion over `m` runs at the attach's commit and a watcher on `m` fires.

See `ticket(implement): maintained-table-attach-skips-parent-side-enforcement` for the main change.

## Review findings

**Fixed in this pass: the attach had no statement-level undo inside an explicit transaction.** The implement handoff said a failure "takes the existing catch … and the statement rollback removes the pending reconcile". That holds only in autocommit. Probe (memory backend): `begin; insert into src …; alter table m set maintained as …` failing on RESTRICT, then `commit`, left `m` plain but holding the reconcile's rows, with `c(10, 2)` orphaned under a verified key. A bulk-scan CHECK failure did the same, so the gap predates this ticket, but it defeated this ticket's rule ("enforcement runs where its failure undoes the write") in any explicit transaction. Fix: `attachMaintainedDerivation` now opens a savepoint (`__attach_N`, the same pattern `refreshMaintainedTable` uses) before the reconcile. The catch rolls it back before restoring the catalog, and the post-try tail (moved into `linkAndPropagateAttach`: covering links, reshape event, unscanned-FK mark, `_propagateBulkWriteChanges`) rolls it back on failure and releases it on success. A connection that joins later gets the savepoint replayed (`joinConnection` → `replaySavepoints`), and an early commit re-joins the same way, as the refresh reshape arm already relies on. Test added: `attach in an explicit transaction: RESTRICT takes back only the attach`. Docs updated in `materialized-views.md` (attach step 5) and `mv-constraints.md` (bulk paths).

**Reshape-arm early-commit gap (handoff asked for a decision).** If a post-reconcile op (retype / recollate / tighten NOT NULL) throws after the early commit, the child writes from CASCADE / SET NULL roll back while the reconcile's deletes stay committed, which can leave an orphan under a verified key. This is part of the accepted early-commit limitation; this change did not make it worse. Recorded as `NOTE:` lines at the attach's `_commitConnectionEarly` call and in the existing accepted-limitation NOTE in `reshapeBackingInPlace`. No ticket filed.

**Checked, no change needed:**
- Correctness of the attach path: enforcement sits under the same `!_isSchemaUnwinding()` guard as the scan, and the unwind still records and cascades. The plan `propagateBulkWriteChanges` requires is present after a successful attach: a fresh derivation has no prior function capture, so `registerMaterializedView` cannot mark it stale through function drift.
- Probes, all behaved correctly (scratch spec, deleted afterwards): a self-referencing FK on `m`, where the attach deletes parent and child together; a CASCADE into a table that is also `m`'s source (non-reshape arm, converging loop); SET NULL on re-attach after a detach; CHECK failure on attach inside an explicit transaction (now rolled back).
- `_maintainRowTimeCoveringStructures` / `_flushDeferredMaintenance` remain in use (DML executor, external changes), so nothing became dead code. No stale references to `propagateRefreshChanges` remain in source or docs.
- Type safety and error handling: no `any`. `_rollbackAndReleaseSavepointBroadcast` swallows its own errors, matching the refresh and DML executor.
- Tests: the implementer's five tests each pin a distinct arm (RESTRICT / CASCADE / option off on attach, the refresh reshape RESTRICT, the assertion now seeing the attach) and were kept. The `captureDispatch` rewrite asserts the same diffs.
- Docs: all four touched docs read correct after the savepoint edit. `module-capabilities.md` dropped its "Not covered yet" line correctly.

**Tripwires already parked by the implementer** (left as they are): interim gate plan during reshape-arm enforcement, a stale refresh with no plan during enforcement, create-fill change-log volume, and the change-log-volume NOTE on `recordMaintenanceChanges`.

**Backlog:** `bug-undone-attach-leaves-derivation-live-over-old-rows` (filed in implement) is still valid. The savepoint takes back the rows but not the catalog switch. Updated its `files:` pointer to `linkAndPropagateAttach` and noted the savepoint under its second reproduction.

**Validation:** `corepack yarn workspace @quereus/quereus test`: 11256 passing, 23 pending, 0 failing. `test:store`: 11249 passing, 30 pending, 0 failing. `corepack yarn lint` in `packages/quereus`: clean, re-run after the final comment-only edits.
