description: Tables kept up to date automatically from other tables can also receive rows with no matching parent, or lose a parent row others point at, while foreign-key checking is switched off. Make the engine record those foreign keys as possibly broken at that moment, as it now does for ordinary statements.
prereq: constraint-trust-marks-unchecked-dml-writes
architecture: docs/mv-constraints.md
difficulty: medium
files:
  - packages/quereus/src/core/derived-row-validator.ts (`validateDerivedRowImage` ~:376 — `fkEnabled` read ~:382, skip of `fk-child` checks)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`enforceParentSideReferentialActions` ~:247 — option early-return ~:252)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`hasApplicableConstraints` ~:1015 — FK term gated on the option ~:1020; the bulk validation callers around ~:1060-1100)
  - packages/quereus/src/schema/manager.ts (`_markConstraintsUnverified`), the grouping helper from `constraint-trust-check-and-foreign-key-readers`
  - packages/quereus/test/maintained-table-refresh-revalidation.spec.ts (~:224), packages/quereus/test/runtime/maintained-parent-fk.spec.ts (~:274)
  - docs/mv-constraints.md (:33 "FK pragma gate at evaluation time", :64 parent-side gate), docs/mv-maintenance.md (:57)
----
Third step of `constraint-trust-check-and-foreign-key-state` (planned 2026-12-02). `constraint-trust-marks-unchecked-dml-writes` makes user DML mark a foreign key unverified when it writes without checking it. A maintained table ("maintained as select …", including materialized views) is written by the maintenance engine, not by a DML statement, and three places there skip foreign-key work when `foreign_keys` is off. Each now marks what it skipped, using the same helper.

## The three sites

1. **Child side, row-time maintenance** — `validateDerivedRowImage` reads the option once per validated image and skips every `fk-child` check when it is off. When it skips at least one, mark the maintained table's FKs those checks stand for unverified (`db.schemaManager._markForeignKeysUnverified`), before returning. Marking must land before any consumer of this maintained table is maintained from the row (MV-over-MV cascade) and before the statement ends; confirm by reading where `validateDerivedRowImage` runs relative to the backing write and the cascade, and say in the handoff. A validator whose table has no FK pays nothing extra.
2. **Parent side, row-time maintenance** — `enforceParentSideReferentialActions` returns early when the option is off, so a maintenance delete or key update of a maintained row orphans rows of tables that reference it. When the option is off and the change list holds a delete or update, mark the FKs `getReferencingForeignKeys(backing)` returns (for an update: only those whose referenced columns changed, if that is cheap to tell; otherwise all — conservative). It runs before the MV-over-MV cascade (docs/mv-constraints.md § Parent-side referential enforcement), so a maintained table maintained from a child table re-plans before it is maintained.
3. **Bulk validation** — create-fill, attach / re-attach reconcile and refresh skip the FK term of the bulk scan when the option is off (`hasApplicableConstraints`). Then every FK of the maintained table comes out unverified: mark them after the reconcile lands and before the statement returns. (A refresh with the option **on** validates every row against every FK and could mark them verified; that belongs to the re-verification arm, `tickets/blocked/constraint-trust-how-a-constraint-is-verified-again.md`. Not here.)

CHECKs need nothing: the validator and the bulk scan evaluate every applicable CHECK regardless of the option, so a maintained table's CHECKs stay verified.

Detach (`alter table … drop maintained`) needs nothing for FK and CHECK state: it lives on the record and travels with it (`constraint-trust-alter-carries-and-marks-state` keeps it across the module's later ALTERs). The NOT NULL detach refusal stays until the state is persisted (arm appended to `tickets/blocked/constraint-trust-foreign-keys-of-databases-written-before-trust-state.md`).

## Edge cases & interactions

- **Announcing inside maintenance.** A mark announces `table_modified` for the maintained table (sites 1, 3) or for the referencing tables (site 2) while maintenance is running inside the source statement. Statements depending on them drop their plans; maintained tables reading them recompile. Confirm by reading that maintenance of the current change does not hold a plan for a table that the recompile replaces mid-loop (the prereq's chain recompile already does this for NOT NULL changes inside `tryRecompileMaterializedViewLive`). Test below covers the observable result.
- **Per-row cost when off.** Sites 1 and 2 run per change; the helper is a no-op without allocation once the FKs are unverified. Inspection.
- **Deferred FK checks.** With the option on, child FK checks of maintenance are deferred to commit (`needsDeferred`); unchanged.
- **Ingestion-driven maintenance.** Maintenance run by `ingestExternalRowChanges` follows these rules too (the option is read the same way); the seam's own policy is `tickets/blocked/constraint-trust-replicated-rows-at-the-ingestion-seam.md`.
- **Rollback**: marks are not transactional (same as DML). **Stale maintained table** detached or refreshed later: state is on the record. Inspection.

## Tests

- `test/runtime/maintained-parent-fk.spec.ts` "foreign_keys pragma off ⇒ no RESTRICT, no cascade" (~:274): additionally assert `foreign_key_info('c')` reports `verified = 0` and that `select count(*) from c where not exists (select 1 from m where m.id = c.m_id)` returns 1.
- `test/maintained-table-refresh-revalidation.spec.ts` "an FK-only maintained table refresh succeeds over an orphan drift when enforcement is off" (~:224): additionally assert the maintained table's FK reports `verified = 0` after the refresh.
- One child-side row-time case: a maintained table with `references parent`, the option off, a source insert that maintains an orphan into it; the FK reports `verified = 0` and the anti-join over the maintained table counts the orphan. Add it beside the closest existing maintained-FK test.

## Docs

- `docs/mv-constraints.md`: the "FK pragma gate at evaluation time" bullet (:33 area) and the parent-side "Gate / cost" bullet (:64 area) — rows admitted with the option off are still not retro-validated, but the affected FKs are now marked unverified, so queries stay correct. Same for the closing "Still out of scope" sentence.
- `docs/mv-maintenance.md` (:57): the coverage prover's no-row-loss proof uses a verified FK only.

## TODO

- Mark at the three sites with the shared helper; confirm ordering against the backing write and the MV-over-MV cascade.
- Extend the two existing tests; add the child-side row-time case.
- Docs above; `corepack yarn lint` (packages/quereus), `corepack yarn test`.

Note from `constraint-trust-marks-unchecked-dml-writes` (implemented 2026-12-02): the runtime helper it added, `parentSideForeignKeysEnforced(db, parentTable, operation, 'restrict' | 'actions', oldRow, newRow)` in `runtime/foreign-key-actions.ts`, returns whether `foreign_keys` is on and, when it is off, marks the inbound keys that kind of work covers and the row can orphan (for an UPDATE, those whose referenced values changed; review narrowed it from every covered key). `assertTransitiveRestrictsForParentMutation` and `executeForeignKeyActions` already call it at their option early-returns, so site 2 may only need its own early return (`database-materialized-views-apply.ts` ~:252) to go through it. `_markForeignKeysUnverified(refs, include?)` now takes an optional per-key filter.
