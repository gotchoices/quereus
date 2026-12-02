description: Turning an existing table into a maintained one, and refreshing one whose shape changed, now stop on or apply the foreign keys of other tables that reference it before anything is committed, and record the change for assertions and watchers, the same as every other maintenance write.
architecture: docs/mv-constraints.md
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`attachMaintainedDerivation`: enforcement inside the try after `validateDeclaredConstraintsOverContents`; `_propagateBulkWriteChanges` after the try replaces the hand-rolled cascade. `rebuildBacking`: enforcement after the bulk scan, before `commitEarly`)
  - packages/quereus/src/runtime/emit/materialized-view.ts (`rebuildAndPropagate` calls `_propagateBulkWriteChanges`)
  - packages/quereus/src/core/database-materialized-views.ts (`enforceRecordAndCascade` split into enforcement + `recordAndCascade`; new `enforceParentSideActions`; `propagateRefreshChanges` → `propagateBulkWriteChanges`, record + cascade only; `recordMaintenanceChanges` doc)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`enforceParentSideReferentialActions` takes the parent's schema + name instead of a plan)
  - packages/quereus/src/core/database.ts (`_enforceParentSideActions`, `_propagateBulkWriteChanges`; `_propagateRefreshChanges` removed)
  - packages/quereus/test/runtime/maintained-parent-fk.spec.ts (new `describe`: whole-table writers)
  - packages/quereus/test/maintained-table-attach-detach.spec.ts (`captureDispatch` spy moved)
  - docs/mv-constraints.md, docs/materialized-views.md, docs/incremental-maintenance.md, docs/module-capabilities.md
----
## What was wrong

Two statements rewrite a maintained table `m` wholesale through the privileged backing surface with one `'replace-all'` reconcile: `alter table m set maintained as <body>` (attach / re-attach, and the attach-to-empty behind `create table … maintained as`) and `refresh materialized view m`. Rows the reconcile deletes or re-keys must run parent-side referential enforcement for tables whose foreign keys reference `m` (RESTRICT walk then CASCADE / SET NULL / SET DEFAULT; with `foreign_keys` off, mark unverified the inbound keys the change can orphan).

- Attach ran none of it and did not record its diff in the change log: a referenced row was deleted silently, with the option on or off, and the key stayed verified over the orphan.
- Refresh ran it after `rebuildBacking` returned. On the reshape arm `rebuildBacking` commits early, so a RESTRICT failure raised its error over rows already committed (orphan left, key verified).

## What changed

One rule for both writers: parent-side enforcement over the realized diff runs inside the region whose failure undoes the write — right after the bulk constraint scan, before any early commit. Recording and the cascade to maintained tables built on `m` stay after the final plan registration.

- `enforceParentSideReferentialActions(ctx, parentSchema, parentName, changes)` — no plan needed. The per-row path passes `plan.backingSchema` / `plan.backingTableName`.
- `MaterializedViewManager.enforceParentSideActions` / `Database._enforceParentSideActions` — the bulk writers' entry.
- `MaterializedViewManager.propagateBulkWriteChanges` / `Database._propagateBulkWriteChanges` (was `propagateRefreshChanges`) — change-log recording + cascade + flush, no enforcement. It throws INTERNAL if the table has no registered plan, as before.
- Attach: enforcement inside the try, under the same `!db._isSchemaUnwinding()` guard as the scan, so a failure takes the existing catch (`restorePrior()` / `restoreReshaped(current)`), and the statement rollback removes the pending reconcile and any cascaded child writes. After the try, `markForeignKeysUnscanned` stays, then `_propagateBulkWriteChanges(live, changes)`. An unwind's re-attach still records and cascades.
- Refresh: enforcement at the end of `rebuildBacking` (both arms), before `commitEarly`. A failure leaves the table stale over its pre-refresh rows, as a bulk-scan failure does.

**Deviation from the plan:** the plan asked for an "enforcement already ran" option on the propagate entry. Both callers now enforce first, so the option would always be set; I left it out, and the entry's doc says the caller must have enforced.

**Behaviour change to check:** the attach now records its diff in the change log, so an assertion over `m` runs at the attach's commit and a watcher on `m` fires. A `create table … maintained as` fill now records one change-log entry per row (NOTE at the call).

## Tests

Added to `test/runtime/maintained-parent-fk.spec.ts`, `describe('whole-table writers enforce before anything commits')`:

- `attach: RESTRICT fails the attach and leaves the table plain with its rows` — error message; `getMaintainedTable` undefined; `m` and `c` unchanged. (Arm 1, option on.)
- `attach: CASCADE removes the child of a row the reconcile deletes`.
- `attach with foreign_keys off marks the referencing key unverified` — `foreign_key_info('c').verified = 0` and the anti-join counts 1. (Arm 1, option off.)
- `refresh reshape arm: RESTRICT fails before the early commit, keeping the pre-refresh rows` — the ticket's arm 2 script; `m` still `(1,1),(2,2)`, stale, no orphan.
- `attach records its diff, so an assertion over the table sees the attach` — fails with `m_small`; before the change the attach succeeded.

The fast-path refresh RESTRICT case was already pinned (`maintained-table-refresh-revalidation.spec.ts`, last test) and still passes.

Changed: `maintained-table-attach-detach.spec.ts` `captureDispatch` spied on `db._maintainRowTimeCoveringStructures`, which the attach called once per change even with no consumers. It now spies on `db._propagateBulkWriteChanges` and collects the `changes` argument. The asserted diffs are unchanged.

## Validation run

- `corepack yarn workspace @quereus/quereus test` — 11255 passing, 23 pending, 0 failing.
- `corepack yarn workspace @quereus/quereus test:store` — 11248 passing, 30 pending, 0 failing. It logs `[TransactionCoordinator] … transaction was committed out from under it` warnings. `quereus-store/src/common/transaction.ts` emits these on purpose when a DDL commit clears the store's savepoint stack. I did not trace which tests emit them, and I have no pre-change baseline to compare against.
- `corepack yarn lint` in `packages/quereus` — clean.

## Known gaps and tripwires

- **Reshape arm, failure after the early commit (not fixed; this change does not make it worse).** On both reshape arms (attach and refresh), if a post-reconcile op (retype / recollate / tighten NOT NULL) throws after the early commit, the reconcile rows stay committed. The child writes a CASCADE / SET NULL / SET DEFAULT made in enforcement are pending and roll back. So with the option on, a child can be left orphaned while its key is still marked verified. Before this change the same path ran no enforcement, which left the same orphan. This follows from the accepted early-commit limitation (the `NOTE:` in `reshapeBackingInPlace`). The post-reconcile ops rarely fail, because the body's rows already fit the target shape. Reviewer: decide whether it needs a ticket or an extra line on that NOTE.
- `NOTE:` tripwires added, both for the "converging feedback loop" shape (a referencing child that is also a source of `m`):
  - Attach reshape arm: the registered plan during enforcement is the interim gate plan.
  - Stale refresh: no plan is registered yet, so a CASCADE into a source is not maintained into the rebuilt rows.
- `NOTE:` at the attach's `_propagateBulkWriteChanges` call: create-fill recording volume. The change-log-volume `NOTE` on `recordMaintenanceChanges` now lists the attach as a third wide-diff source.
- Option off: the attach marks inbound keys unverified inside the try. If the attach later fails, the mark stays. Marks are not transactional by design (`docs/module-capabilities.md`), and a spurious mark costs only an optimization.
- **Filed `tickets/backlog/bug-undone-attach-leaves-derivation-live-over-old-rows.md`** for the "check while there" item. Confirmed: if a consumer's cascade fails inside the attach statement, a commit-time assertion fails, or an explicit `rollback` follows, `m` stays a live, non-stale maintained table holding its pre-attach rows. Refresh already handles this case with `_onTransactionUndo` + `markStaleIfPresent`; attach has no such hook. The assertion trigger is newly reachable because the attach now records its diff; before, the attach wrongly succeeded instead.
