description: Tables kept up to date automatically from other tables now record their foreign keys as possibly broken when they receive unchecked rows (or lose a referenced row) while foreign-key checking is switched off, as ordinary statements already do. Review the three places this happens and their ordering.
architecture: docs/mv-constraints.md
files:
  - packages/quereus/src/core/derived-row-validator.ts (`DerivedRowConstraintValidator.foreignKeys`, the mark at the top of `validateDerivedRowImage`)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`enforceParentSideReferentialActions`: per-change gate through `parentSideForeignKeysEnforced(…, 'all', …)`)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`ParentSideFkWork` gains `'all'`, `keysCoveredBy`)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`markForeignKeysUnscanned`; call in `attachMaintainedDerivation` before the reconcile cascade)
  - packages/quereus/src/runtime/emit/materialized-view.ts (`rebuildAndPropagate`: call after re-registration, before `_propagateRefreshChanges`)
  - packages/quereus/src/core/database-materialized-views.ts (NOTE in `maintainRowTime` only)
  - packages/quereus/test/logic/51.8-maintained-table-declared-constraints.sqllogic (section 3), packages/quereus/test/runtime/maintained-parent-fk.spec.ts, packages/quereus/test/maintained-table-refresh-revalidation.spec.ts
  - docs/mv-constraints.md, docs/module-capabilities.md (§ Constraint verification state: new "What unchecked maintenance marks"), docs/mv-schema-change.md (§ A source's verification change), docs/mv-maintenance.md (:57)
----
Third step of `constraint-trust-check-and-foreign-key-state`. `constraint-trust-marks-unchecked-dml-writes` made user DML mark a foreign key unverified when it writes without checking it. A maintained table (`create table … maintained as select …`, materialized views included) is written by the maintenance engine, which skipped foreign-key work in three places when `foreign_keys` is off. Each now marks what it skipped.

## What changed

- **Child side, row-time** — `buildDerivedRowValidator` records, per validator, the foreign keys its `fk-child` checks stand for (`foreignKeys`, `{ childTable, fk }` pairs). `validateDerivedRowImage` reads the option once per image; when it is off and that list is non-empty it calls `_markForeignKeysUnverified(validator.foreignKeys)` before the check loop. A validator with no FK checks pays one length test. The poisoned validator carries an empty list (its one check throws before any image is admitted).
- **Parent side, row-time** — the early return in `enforceParentSideReferentialActions` became a per-change `parentSideForeignKeysEnforced(db, parent, op, 'all', oldRow, newRow)`: with the option off it marks every inbound key the change can orphan (for an update, only keys whose referenced values changed, compared binary) and skips both engine calls. `'all'` is a new `ParentSideFkWork` value meaning "every inbound key", used only here.
- **Bulk (create-fill, attach / re-attach reconcile, refresh)** — `markForeignKeysUnscanned(db, mt)`: when the option is off and the table declares foreign keys, `_markConstraintsUnverified` on all of them, returning the live record. Called at the end of `attachMaintainedDerivation` (after the reshape `table_modified`, before the reconcile cascade and the `materialized_view_added/modified` event, which now carries the marked record; skipped during a schema unwind, which runs no scan) and in `rebuildAndPropagate` (after `registerMaterializedView`, before `_propagateRefreshChanges`; the returned record is the marked one). It is deliberately not inside `validateDeclaredConstraintsOverContents` / `rebuildBacking`: the reshape arms re-register the record after the scan from module answers carried from records that never saw the mark, so a mark made there is lost.
- CHECKs: nothing, as the ticket said (both validators evaluate CHECKs whatever the option).

## Ordering (confirmed by reading)

- Row-time: `postApplyBackingChanges` runs apply → `validateDerivedChanges` (site 1 marks) → `enforceRecordAndCascade` → `enforceParentSideReferentialActions` (site 2 marks) → change-log record → cascade `maintainRowTime(backingBase, …)`. Both marks land after the backing write and before any consumer is maintained from the row; the full-rebuild/residual flush path uses the same `postApplyBackingChanges`. Ingestion (`ingestExternalRowChanges`) reaches the same functions.
- A mark announces `table_modified`. The maintenance manager's listener then recompiles live consumers in place (or stales them) and, for a mark on the maintained table itself, rebuilds that table's own validator (own-name match in `rebuildConstraintValidatorsFor`) — one validator compile per first mark. `maintainRowTime` fetches `rowTime.get(key)` per key, so the cascade uses the recompiled plan. The in-flight `validateDerivedChanges` keeps the old validator object for the rest of its batch; its later marks resolve by name and change nothing.
- Mid-loop re-registration: a consumer recompiled while `maintainRowTime` iterates the live `rowTimeBySource` Set is re-added at its end and can be visited twice for one change. Harmless (every arm's apply is idempotent per change); parked as a NOTE in `maintainRowTime`.

## Observed behaviour worth a reviewer's eye

A consumer created while the key was verified, whose body's join to the parent was eliminated through that key, records only the tables its optimized body read (`derivation.sourceTables` lacks the parent). When the mark lands, its re-plan keeps the join, `describeSourceDrift` declines the recompile, and the consumer goes **stale** (not recompiled live) until `refresh`. Reads of a stale view re-plan its body, so answers stay correct, and because the mark precedes the cascade the orphan is never maintained into it. Without the mark (or with the mark after the cascade) the consumer holds the orphan. Documented in docs/mv-schema-change.md; the same happens for the DML marks of the prior ticket. Whether staling is acceptable here, versus some keep-live path, is a design question this ticket did not take up.

## Tests (each checked to fail with its site's mark disabled)

- `51.8-maintained-table-declared-constraints.sqllogic` § 3, after the pragma-off `insert into csrc values (13, 77)`: `foreign_key_info('mfk')` reports `verified = 0`, and the anti-join over non-NULL refs counts the orphan (site 1). New block `csrc2` / `mfk2` / `mjoin`: an unchecked orphan maintained into `mfk2` never reaches `mjoin` (a consumer joining `mfk2` to `parent` through the key) — pins mark-before-cascade (without it `mjoin` holds `[1,2]`).
- `maintained-parent-fk.spec.ts` "foreign_keys pragma off ⇒ no RESTRICT, no cascade": `foreign_key_info('c')` `verified = 0` and the anti-join counts 1 (site 2).
- `maintained-table-refresh-revalidation.spec.ts` "an FK-only maintained table refresh succeeds over an orphan drift when enforcement is off": the pragma is now switched off *after* the create (so the create-fill checks the key), the test asserts `verified = 1` before the refresh and `0` after (site 3, refresh call). The original intent — refresh admits the orphan on the fast path — is unchanged.

## Gaps / not done

- The attach call of `markForeignKeysUnscanned` has no test of its own (same helper as the refresh call, which is tested); a `create table … maintained as` with the option off then `foreign_key_info` would cover it.
- Bulk paths read the option when they mark (end of the operation), not at scan time; both are inside one statement, so a toggle in between needs the option changed through the API while the statement is running.
- On the trust-the-origin apply path (`_isFkRestrictSuppressed`), with the option off the `'all'` gate now marks RESTRICT keys too (previously the whole function returned early with the option off). Conservative; the seam's policy is `tickets/blocked/constraint-trust-replicated-rows-at-the-ingestion-seam.md`.
- A refresh or attach with the option on checks every row against every FK but marks nothing verified — the re-verification arm, `tickets/blocked/constraint-trust-how-a-constraint-is-verified-again.md`.
- Marks are not transactional (same as DML).

## Validation run

`corepack yarn lint` and `typecheck` (packages/quereus) clean; `corepack yarn workspace @quereus/quereus test` 11250 passing; after building the engine, every other workspace's `test` passes; `51.8` and `41.20` sqllogic also pass with `QUEREUS_TEST_STORE=true`.
