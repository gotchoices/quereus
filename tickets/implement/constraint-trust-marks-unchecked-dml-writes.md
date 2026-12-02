description: When a statement writes rows while foreign-key checking is switched off, the engine now records that the affected foreign keys may no longer hold, before the first row is written, so queries stop silently leaving out rows that have no parent.
prereq: constraint-trust-check-and-foreign-key-readers
architecture: docs/module-capabilities.md#constraint-verification-state
difficulty: hard
files:
  - packages/quereus/src/planner/building/insert.ts (child FK gate ~:1003, upsert gate ~:500), update.ts (~:278), delete.ts (~:224)
  - packages/quereus/src/planner/nodes/ (the `DmlExecutorNode` — new plan-level fields)
  - packages/quereus/src/runtime/emit/dml-executor.ts (`emitDmlExecutor` ~:434; `countUpdateCall` ~:462 is called before each of the four `vtab.update` sites)
  - packages/quereus/src/runtime/foreign-key-actions.ts (option early-returns ~:74, ~:222, ~:394), packages/quereus/src/runtime/fk-statement-batch.ts (~:150, ~:269, ~:330), packages/quereus/src/planner/building/foreign-key-builder.ts (`getBatchableRestrictFks` ~:554)
  - packages/quereus/src/planner/building/view-mutation-builder.ts (~:547, ~:567 — lens logical FK gates; see edge cases)
  - packages/quereus/src/schema/manager.ts (`_markConstraintsUnverified`, from the prereq)
  - packages/quereus-bundle/src/import.ts (:70-85), packages/quereus-bundle/src/import-verify.ts (:22-76)
  - tests: test/optimizer/fk-trust-gated-by-capability.spec.ts, test/property.spec.ts (17 sites from ~:5349), test/logic/41-foreign-keys*, 41.1, 41.2.4, 41.4, 41.16, 43.3, 47.3, 47.5, 50.4, 51.8, 93.4, 06.4.3, 06.4.4, 103.1 (the files that switch `foreign_keys` off; triage each), packages/quereus-bundle tests
  - docs/module-capabilities.md, docs/bundle.md (:175-177), docs/optimizer-rule-families.md (:187, :195), docs/optimizer-joins.md (:213), docs/optimizer-rules.md (:43), docs/optimizer-fd.md, docs/determinism.md (:267), the `foreign_keys` option description in packages/quereus/src/core/database.ts (~:484) and its doc page
----
Second step of `constraint-trust-check-and-foreign-key-state` (planned 2026-12-02). The prereq gives each foreign key an `unverified` state that the optimizer respects. This ticket makes the engine set it for its own DML: any INSERT, UPDATE or DELETE that writes rows without checking a foreign key marks that foreign key unverified before the first row reaches the module. It retires `tickets/backlog/bug-optimizer-trusts-foreign-keys-written-with-enforcement-off.md` (deleted by the planner; its reproduction is below and becomes this ticket's test).

## The defect (reproduction verified 2026-12-01 on v5.8.0)

```ts
const db = new Database();
await db.exec('create table p (id integer primary key); create table c (id integer primary key, pid integer references p(id))');
db.options.setOption('foreign_keys', false);
await db.exec('insert into c values (1, 7)');
db.options.setOption('foreign_keys', true);
// select count(*) from c where not exists (select 1 from p where p.id = c.pid)   → 0  (wrong: row 1 is an orphan)
// select count(*) from c left join p on p.id = c.pid where p.id is null          → 1
```

`pid` is NOT NULL (Quereus's default), which the anti-join fold needs. `@quereus/bundle`'s `importBundle` reaches the same state on purpose: it switches the option off while loading, reports orphans, and keeps them.

## Why "what the plan was built with" is not enough on its own

At v5.8.0 the `foreign_keys` option has no change handler and does not invalidate prepared plans. Child-side checks (and per-row parent RESTRICT probes when the statement is not batchable) are built into the plan when it is planned (`insert.ts` ~:1003 / ~:500, `update.ts` ~:278, `delete.ts` ~:224). The parent-side actions (cascade / set null / set default), the transitive RESTRICT walk and the batched RESTRICT probes re-read the option at run time (`foreign-key-actions.ts`, `fk-statement-batch.ts`). So a plan built with the option on still runs its child checks after it is turned off but skips the cascades; a plan built with it off skips child checks after it is turned on. The rule below handles both directions without changing what the option does.

## The rule

**Plan-level facts.** Each DML builder reads the option **once** per build (one local, used by every gate it has today) and records on the `DmlExecutorNode`:

- `foreignKeysCheckedAtBuild: boolean` — the value it read.
- `breakableForeignKeys: ReadonlyArray<{ childTable: TableSchema; fk: ForeignKeyConstraintSchema }>` — the foreign keys this statement can break if nothing checks them, computed regardless of the option:
  - **child side** (the target's own FKs): INSERT — all; UPDATE — those whose child columns the statement assigns (`assignedColumnIndices`, the filter `update.ts` already uses); upsert DO UPDATE — all (as `insert.ts` ~:500 already checks all).
  - **parent side** (FKs on other tables, or the target itself, that reference the target, from `getReferencingForeignKeys`): DELETE — all; UPDATE — those whose referenced columns the statement assigns; INSERT — all, only when the statement can delete or re-key an existing row (an `or replace` conflict path, a table-level `on conflict replace` default, or an upsert DO UPDATE arm); otherwise none.
  - **empty** for an INSERT with `skipRowChecks` (the ALTER PRIMARY KEY row copy, `runtime/emit/alter-table.ts` ~:2482): it copies rows already in the table; `constraint-trust-alter-carries-and-marks-state` carries the original record's state onto the rebuilt table instead.
  - The list is computed for a table with no FKs and nothing referencing it as the shared empty array (no cost).

**Execution.** Before the first row of an execution reaches the module — beside `countUpdateCall`, guarded by a once-per-execution flag — when `!plan.foreignKeysCheckedAtBuild || !db.options.getBooleanOption('foreign_keys')`, call the prereq's `db.schemaManager._markForeignKeysUnverified(plan.breakableForeignKeys)`. An execution that writes no row marks nothing. When the option is on both at build and at execution, nothing is marked. This over-marks the child side in the "built on, run off" case (its baked checks did run); that is conservative and accepted.

**Runtime backstop.** The runtime sites that early-return because the option is off — `executeForeignKeyActions` (~:74), `assertTransitiveRestrictsForParentMutation` (~:222), the third physical site (~:394), the batch gates in `fk-statement-batch.ts` — mark, before returning, the inbound FKs of the parent table they would have handled (`getReferencingForeignKeys(parent)`, filtered by the action kind that site handles). With the execution rule in place these calls are no-ops; they matter only when the option is switched off from JavaScript between pulls of a statement already executing (then the remaining rows skip runtime-read enforcement). In that case the mark lands after that row's write, still inside the statement's lock hold; record that as a `NOTE:` at the shared helper ("marks after the write for a mid-execution toggle; if that path ever matters, make the runtime sites read the execution's own value instead of the live option"). The no-op check must stay cheap: no allocation when everything is already unverified.

**Cascades and other nested statements** are executions of their own and follow the same rule.

## Edge cases & interactions

- **The reproduction** (test, below) and its parent-side twin: `delete from p` with the option off leaves an orphan in `c`; `c`'s FK is unverified and the anti-join counts it.
- **Maintained tables over the written table — the cross-subsystem case.** Marking announces `table_modified` for the child table(s) inside the executing statement; every live maintained table reading them recompiles before the first row is written, so row-time maintenance for this statement runs on a plan that no longer eliminates a join through the FK. Required test: `p`, `c` as above; `mt (id integer primary key) maintained as select c.id from c join p on p.id = c.pid` (the join is eliminable through the FK while it is verified); with the option off, `insert into c values (2, 99)`; after the statement `select id from mt order by id` equals `select c.id from c join p on p.id = c.pid order by c.id` (row 2 absent). Also confirm by reading that the executor does not hold a maintenance handle captured before the mark that the recompile replaces (if it does, re-read it after marking).
- **The executing statement's own plan** is dropped by its own announcement (it depends on the table); the execution in flight keeps the plan it started with (prereq guarantee 3). A prepared statement executed again re-plans once; later executions find the FK already unverified and announce nothing (inspection; no thrash).
- **Rollback.** The mark is not transactional: a rolled-back unchecked write leaves the FK unverified. Conservative; document it.
- **Self-referencing FK** (child = parent) appears in both sides of the list; marking is idempotent. **Cross-schema FK**: the child table is resolved through the FK's own schema. Inspection.
- **Zero-row statements** mark nothing (the flag is set at the first write). Inspection.
- **`skipRowChecks`** marks nothing (empty list). Inspection.
- **Lens-routed writes.** The basis DML they produce are ordinary executions and follow the rule. Logical (lens-slot) FKs: confirm by reading that no optimizer reader trusts a logical table's FK (`seedTableForeignKeyInds` / `lookupCoveringFK` never see a lens-slot table — logical reads are rewritten to the body). If one does, the lens child/parent gates in `view-mutation-builder.ts` (~:547, ~:567) contribute to the same list. Record what you found in the handoff.
- **Ingestion** (`ingestExternalRowChanges` / `ingestExternalRowWrite`) and its RESTRICT suppression (`_setFkRestrictSuppressed`) are NOT covered here: that is the owner's decision in `tickets/blocked/constraint-trust-replicated-rows-at-the-ingestion-seam.md`. Nested cascade DML during ingestion runs with the option on and marks nothing; leave it.
- **Maintained-table writers** (derived-row validator, maintenance parent-side actions, bulk validation) are `constraint-trust-marks-unchecked-maintenance-writes`. **ADD CONSTRAINT with the option off** is `constraint-trust-alter-carries-and-marks-state`.
- **Bundle import.** `importBundle` switches the option off, so every FK whose child or parent table received rows becomes unverified, even when its verify pass finds no violation. Until re-verification exists (`tickets/blocked/constraint-trust-how-a-constraint-is-verified-again.md`, whose arm makes the verify pass restore trust) those FKs stay unverified for the session. Say so in `docs/bundle.md` § Verification, replacing the "fix the data before relying on queries" warning with the new behaviour (queries are correct; the FK-based optimizations stop until re-verified). Update the bundle tests that assert on plans or on trust, if any.
- **Stored databases.** The state is not persisted yet (`tickets/blocked/constraint-trust-foreign-keys-of-databases-written-before-trust-state.md`): a store database reopened after an unchecked write trusts the FK again. State this limit in `docs/module-capabilities.md`.

## Tests

- New `.sqllogic` (number it beside the FK files, e.g. `41.x-fk-written-unchecked-is-unverified.sqllogic`): the reproduction (child-side insert, `count(*)` → 1, `foreign_key_info('c')` `verified` → 0); the parent-side twin (`delete from p` with the option off); a statement with the option on both at build and run leaves `verified = 1`. Keep it short.
- The maintained-table test above (spec or sqllogic, wherever maintained-table tests live).
- `test/optimizer/fk-trust-gated-by-capability.spec.ts`: its control cases create orphans with `pragma foreign_keys = false` and today show the orphan leaking on the plain memory module; they must now show correct answers. Keep the capability cases as they are (the flag still works).
- Triage every listed test file that switches the option off: a result that changes from wrong to right is the fix (update the expectation and say so in the handoff); a plan-shape expectation that loses a fold after an unchecked write is expected (update it); anything else is a bug in this change. `test/property.spec.ts`'s 17 sites create dangling child rows on purpose — check whether their oracles assumed the fold.

## Docs

- `docs/module-capabilities.md` § Constraint verification state: the engine marks FKs for its own unchecked DML (the rule above, briefly), not transactional, not persisted yet.
- `docs/optimizer-rule-families.md` (:187, :195), `docs/optimizer-joins.md` (:213), `docs/optimizer-rules.md` (:43), `docs/optimizer-fd.md`, `docs/determinism.md` (:267): wherever the text says the optimizer assumes an FK holds unless a module flag says otherwise, add "and the FK is verified". `docs/optimizer-fd.md` has ~176 words of room.
- The `foreign_keys` option description (`core/database.ts` ~:484) and its user doc: writes made while it is off mark the affected foreign keys unverified.
- `docs/bundle.md` § Verification as above.

## TODO

- Builders: read the option once; record `foreignKeysCheckedAtBuild` and `breakableForeignKeys` on `DmlExecutorNode` (child/parent rules above; empty for `skipRowChecks`).
- Executor: once-per-execution mark before the first `vtab.update`, beside `countUpdateCall`.
- Runtime backstop at the option early-returns, with the `NOTE:`.
- Confirm the logical-FK and maintenance-handle points; record findings.
- Tests and docs above; delete nothing else from the board (the backlog bug ticket is already removed).
- `corepack yarn lint` (packages/quereus), `corepack yarn test`; run the bundle package tests.
