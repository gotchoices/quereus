description: Turning an existing table into a maintained one (and refreshing one whose shape changed) can delete rows that other tables still reference without stopping or recording it; make both whole-table rewrites enforce and record referencing foreign keys the way every other maintenance write does.
architecture: docs/mv-constraints.md
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`attachMaintainedDerivation` ~L1218: the try block around the reconcile, the bulk scan ~L1466, the early commit ~L1486, the hand-rolled cascade after the try ~L1543; `rebuildBacking` ~L1855: bulk scan then early commit ~L1893-1895)
  - packages/quereus/src/runtime/emit/materialized-view.ts (refresh: `registerMaterializedView` → `markForeignKeysUnscanned` → `_propagateRefreshChanges`, ~L310-324)
  - packages/quereus/src/core/database-materialized-views.ts (`enforceRecordAndCascade` ~L829, `propagateRefreshChanges` ~L868, `recordMaintenanceChanges` doc comment ~L895-935)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`enforceParentSideReferentialActions` ~L249 — uses only `plan.backingSchema` / `plan.backingTableName` from the plan)
  - packages/quereus/src/core/database.ts (`_propagateRefreshChanges` ~L3426)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`parentSideForeignKeysEnforced`, `assertTransitiveRestrictsForParentMutation`, `executeForeignKeyActionsAndLens` — unchanged, reused)
  - packages/quereus/test/runtime/maintained-parent-fk.spec.ts
  - docs/mv-constraints.md (§ bulk paths paragraph), docs/module-capabilities.md (§ What unchecked maintenance marks — delete the "Not covered yet" line)
repro: verified
----
## The defect

Two whole-table writers rewrite a maintained table `m` through the privileged backing surface with one `'replace-all'` reconcile: `alter table m set maintained as <body>` (attach / re-attach, also the attach-to-empty behind `create table … maintained as`) and `refresh materialized view m`. Every other maintenance write sends its realized diff through parent-side referential enforcement (`enforceParentSideReferentialActions`: with `foreign_keys` on, the RESTRICT walk then CASCADE / SET NULL / SET DEFAULT; with it off, mark unverified the referencing keys the change can orphan). The two bulk writers get it wrong in two different ways.

### Arm 1 — attach runs no parent-side work and records nothing (verified)

After the try/catch that restores the prior catalog record on failure, `attachMaintainedDerivation` hand-rolls the cascade (`_maintainRowTimeCoveringStructures` per change + `_flushDeferredMaintenance`). It never calls parent-side enforcement and never records the diff in the change log.

```sql
create table src (id integer primary key, v integer);
insert into src values (1, 1);
create table m (id integer primary key, v integer);
insert into m values (1, 1), (2, 2);
create table c (cid integer primary key, m_id integer references m(id));
insert into c values (10, 2);
-- optionally: pragma foreign_keys = off;   (set it AFTER the inserts, or the insert into c marks the key itself)
alter table m set maintained as select id, v from src;   -- succeeds
select verified from foreign_key_info('c');              -- 1
select count(*) as n from c where not exists (select 1 from m where m.id = c.m_id);  -- 0, should be 1
```

Observed with the option both on and off: attach succeeds, key stays verified, the anti-join folds to empty.

Prototype check (reverted): calling `enforceParentSideReferentialActions(live, changes)` inside the try, right after `validateDeclaredConstraintsOverContents`, gave the expected results — option on: `DELETE on 'm' violates RESTRICT from 'c'`, `m` back to a plain table with rows `(1,1),(2,2)`; option off: attach succeeds and `foreign_key_info('c').verified` = 0; `on delete cascade`: the child row is removed.

### Arm 2 — refresh's reshape arm enforces after its early commit (verified)

`refresh` already calls `_propagateRefreshChanges` (enforce → record → cascade), but only after `rebuildBacking` returns. On the reshape arm `rebuildBacking` commits the reconcile early (`commitEarly: true`, so the post-reconcile retype can scan committed rows). A RESTRICT failure then raises the error over rows that are already committed:

```sql
pragma foreign_keys = true;
create table src (id integer primary key, v integer);
insert into src values (1, 1), (2, 2);
create table m (id integer primary key, v integer) maintained as select id, v from src;
create table c (cid integer primary key, m_id integer references m(id));
insert into c values (10, 2);
alter table src alter column v set data type text;   -- m goes stale, plan released
delete from src where id = 2;                          -- no maintenance while stale
refresh materialized view m;  -- error: DELETE on 'm' violates RESTRICT from 'c'
select * from m;                                       -- (1,'1') only: the reconcile stayed committed
select verified from foreign_key_info('c');            -- 1, with c(10) orphaned
```

Same root as arm 1: where the bulk writers run parent-side enforcement relative to the point their writes become irreversible.

## Design

One rule for both bulk writers: **parent-side enforcement over the reconcile's realized diff runs inside the region whose failure undoes the write** — after the bulk constraint scan, before any early commit, under the same `!db._isSchemaUnwinding()` guard as the scan. Change-log recording and the cascade to maintained tables built on `m` stay in the shared tail after registration.

- Make `enforceParentSideReferentialActions` callable without a `MaintenancePlan` (it reads only `plan.backingSchema` / `plan.backingTableName`): take the parent schema+name (or the `TableSchema`), keep the per-row call sites in `enforceRecordAndCascade` passing the plan's names. Expose it to the emitters through a `Database._…` internal like `_propagateRefreshChanges`.
- Turn `propagateRefreshChanges` into the one "propagate a bulk write's diff" entry (rename to fit, e.g. `propagateBulkWriteChanges`) with an option saying parent-side enforcement already ran, so it does record → cascade only. Split `enforceRecordAndCascade` so the record+cascade tail is reusable without the enforcement call.
- **Attach** (`attachMaintainedDerivation`): inside the try, immediately after the `validateDeclaredConstraintsOverContents` block and before the `_commitConnectionEarly` branch, run parent-side enforcement over `changes` (skipped while unwinding). A failure lands in the existing catch with the reconcile still pending: `restorePrior()` on the plain arm, `restoreReshaped(current)` once pre-reconcile ops ran — the statement's rollback removes the reconcile rows and any cascaded child writes. After the try, keep `markForeignKeysUnscanned` where it is and replace the hand-rolled `_maintainRowTimeCoveringStructures` loop + flush with the shared propagate entry (enforcement already done). This also records the attach's diff in the change log, so assertions and watchers over `m` see it, as they do for a refresh. An unwind's re-attach still records and cascades (it does today's cascade); only enforcement is skipped.
- **Refresh**: move the reshape arm's enforcement before the early commit. Simplest placement that keeps refresh's plan-registration ordering for the non-reshape arm: run the enforcement inside `rebuildBacking` after its bulk scan and before `commitEarly` (for every refresh — the fast path's writes are still pending there too), and call the propagate entry with enforcement already done. Its failure leaves the MV stale with the reconcile rolled back, matching a bulk-scan failure.

Points to keep in mind:

- At the new placement the diff's row images and the catalog record agree (both pre-`postReconcileOps` on a reshape), which is better than today's refresh, whose images predate the retype the record has already applied.
- On the attach reshape arm and on a stale refresh, the row-time plan registered at enforcement time is the interim gate plan (attach) or none (refresh of a stale MV). A CASCADE / SET NULL action that writes a table which is itself a source of `m` (the "converging feedback loop" case in `maintained-parent-fk.spec.ts`) would then be maintained into `m` by the interim plan, or not at all. Contrived (needs a referencing child that is also a source, plus a reshape or stale refresh); leave a `NOTE:` tripwire at the enforcement call rather than reorder registration.
- Create path: `createMaintainedTable` reaches the same code; its diff is all inserts (no parent-side work) and recording them is inert (nothing can reference or assert over a table created in this statement). Accept the O(rows) change-log entries; if create-fill volume ever matters, skip recording when there was no prior table — leave a `NOTE:` at the call.
- Check while there: a failure in the post-try consumer cascade (a consumer maintained table's own constraint) already leaves the new derivation registered while the statement rolls back. Not introduced here; if confirmed, file it as its own `bug-` ticket in backlog rather than widening this one.
- Update the `recordMaintenanceChanges` doc comment: its bullet saying attach writes the attached table "unrecorded" becomes false.

## Tests

In `packages/quereus/test/runtime/maintained-parent-fk.spec.ts`, a `describe` for the bulk writers, one test per behaviour:

- attach, option on, default RESTRICT: the attach fails with the RESTRICT message; `m` is still a plain table (`schema()` type `table`) with its original rows; `c` unchanged.
- attach, option on, `on delete cascade`: attach succeeds; the referencing child row is gone.
- attach, option off (set after the inserts): attach succeeds; `foreign_key_info('c').verified` = 0 and the anti-join count is 1.
- refresh reshape arm, option on, RESTRICT (the arm 2 script): the refresh fails; `m` still holds the pre-refresh rows and stays stale; `c` not orphaned.
- attach records its diff: an assertion over `m` that the attach's new contents violate fails the attach statement (or its commit). Only if it is cheap to express; it pins the change-log arm.

## TODO

- Refactor `enforceParentSideReferentialActions` to take the parent table rather than a plan; expose a `Database._…` internal for the emitters.
- Split `enforceRecordAndCascade` / generalize `propagateRefreshChanges` into the shared bulk-write propagate entry with an "enforcement already ran" option; update `_propagateRefreshChanges` and its callers.
- Attach: add enforcement inside the try after the bulk scan, before the early commit (unwind-guarded); replace the post-try hand-rolled cascade with the shared entry.
- Refresh: run enforcement in `rebuildBacking` after the bulk scan, before `commitEarly`; propagate with enforcement already done.
- `NOTE:` tripwires: interim/absent plan during enforcement (feedback loop); create-path recording volume.
- Tests above; run `yarn workspace @quereus/quereus test` and `yarn lint` in `packages/quereus`.
- Docs: `docs/mv-constraints.md` bulk-paths paragraph (attach and refresh both run parent-side enforcement over their diff before any early commit, and record it); `docs/module-capabilities.md` § What unchecked maintenance marks — add attach/refresh deletes and re-keys to the parent-side bullet and delete the "Not covered yet" line; fix the `recordMaintenanceChanges` comment.
