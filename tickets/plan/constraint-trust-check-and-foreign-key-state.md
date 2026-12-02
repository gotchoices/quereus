description: The optimizer assumes every declared CHECK and foreign key holds for every stored row, unless the storage module says none of its tables can be trusted at all. Rows written while foreign-key checking was switched off break that assumption and some queries then silently leave rows out. Record per CHECK and per foreign key whether stored rows are known to satisfy it, have the engine itself mark a foreign key as unknown when it lets unchecked rows in, and draw conclusions only from the ones that are known.
prereq: constraint-trust-not-null-state-per-column
architecture: docs/module-capabilities.md
difficulty: hard
files:
  - packages/quereus/src/schema/table.ts (`RowConstraintSchema` :1148, `ForeignKeyConstraintSchema` :1284)
  - packages/quereus/src/planner/util/ind-utils.ts (`permitsOrphans` :67, `lookupCoveringFK` :103 — module gate at :111, per-FK loop at :123; `seedTableForeignKeyInds` :207 — gates at :214 and :221)
  - packages/quereus/src/planner/analysis/check-extraction.ts (`getTrustedCheckExtraction` :91 — the one gate; `extractCheckConstraints` :111 — per-check loop; cache keyed by `TableSchema` :43)
  - packages/quereus/src/schema/constraint-builder.ts (`validateChecksOverExistingRows` :587, `validateForeignKeyOverExistingRows` :717, `validateAddedForeignKeyOverExistingRows` :748 — no-op when `foreign_keys` is off, :754)
  - packages/quereus/src/runtime/emit/add-constraint.ts (`rejectCheckViolatedByExistingRows` :341 — skipped under the CHECK flag and while a failed `apply schema` unwinds)
  - packages/quereus/src/core/database.ts (`foreign_keys` option :484 — no `onChange`), packages/quereus/src/runtime/emit/dml-executor.ts, packages/quereus/src/planner/building/insert.ts (:1003, :500), update.ts (:278), delete.ts (:224)
  - packages/quereus/src/core/database-external-changes.ts (the ingestion seam: re-validates nothing)
  - packages/quereus-bundle/src/import.ts (:70-85), import-verify.ts (:22-76)
  - packages/quereus-store/src/common/store-module-catalog.ts (catalog entries are generated DDL text, :118-172), key-builder.ts (`\x00meta\x00{name}` entries :277-316)
  - packages/quereus/src/schema/manager.ts (`setConstraintVerification`, from the prereq)
  - tickets/backlog/bug-optimizer-trusts-foreign-keys-written-with-enforcement-off.md (the wrong-result reproduction this closes)
  - docs/invariants.md (OPT-059), docs/optimizer-fd.md (§ Inclusion Dependency Tracking, § Check-derived contributions), docs/module-capabilities.md, docs/sql-alter.md, docs/bundle.md, docs/mv-constraints.md
----
Fourth step of "keep declared apart from verified" (request from Lamina's board, ticket `per-constraint-trust-state-replaces-grandfathering-flags`; direction decided by Nathan Allan, 2026-12-01). The prereq built the per-column NOT NULL state, `SchemaManager.setConstraintVerification`, and the invalidation guarantee. This ticket extends the same state to CHECK and foreign-key constraints and makes the engine itself a reporter. It is a plan ticket: the parts below marked **settled** are read from the code at v5.8.0; the parts marked **open** need design before an implement ticket is emitted. Two questions that are the owner's to answer are filed separately and each carries its own arm of the work: `constraint-trust-foreign-keys-of-databases-written-before-trust-state` (persistence, and what an old stored database loads as) and `constraint-trust-how-a-constraint-is-verified-again` (the re-verification surface).

## The defect this closes

`tickets/backlog/bug-optimizer-trusts-foreign-keys-written-with-enforcement-off.md` (reproduction verified there): with `foreign_keys` off a child row with no parent is stored; with it back on, `select count(*) from c where not exists (select 1 from p where p.id = c.pid)` returns 0. `@quereus/bundle`'s `importBundle` reaches the same state on purpose (it switches the option off while loading and reports, but keeps, orphaned rows). The module flags do not help: they are per module and for good, and memory and store do not declare them.

A second instance of the same class, measured 2026-12-01 on the built v5.8.0 package: `Database.ingestExternalRowChanges` re-validates nothing, so a row reported through it with NULL in a NOT NULL column is carried into a maintained table, and `select id from mt where v is null` then returns nothing while `count(*)` and `count(v)` differ.

## Settled

**The state.** `RowConstraintSchema.unverified?: boolean` and `ForeignKeyConstraintSchema.unverified?: boolean`, with the same meaning and the same exclusions as the prereq's `ColumnSchema.notNullUnverified` (a fact about stored rows; never in DDL, the catalog comparison, the schema hash, or anything a peer receives). `ConstraintVerificationChange` gains `checks` and `foreignKeys`, each a map from constraint name to verified. `create table` names every unnamed constraint since 5.6 (ticket `create-table-names-every-unnamed-constraint`, invariant SCH-005), but `name` is still optional in the schema types (backlog `debt-constraint-schema-name-required`), so the implement ticket must say what addresses a constraint that has no name (an older stored catalog, a schema built by a module).

**Where it is read.** Two functions grant trust today, and both already loop per constraint:

| Consumer (v5.8.0 site) | Through | Needs |
| --- | --- | --- |
| INNER join elimination (`rule-join-elimination.ts` :258) | `lookupCoveringFK` | verified |
| Semi-join made trivial by a foreign key (`rule-semi-join-fk-trivial.ts` :71) | `lookupCoveringFK` | verified |
| Anti-join folded to empty (`rule-anti-join-fk-empty.ts` :72) | `lookupCoveringFK` | verified |
| Fan-out lookup join, `atMostOne-inner` mode (`rule-fanout-lookup-join.ts` :551) | `lookupCoveringFK` | verified |
| Coverage prover, no-row-loss (`coverage-prover.ts` :845, and the inclusion facts it reads at :886) | `lookupCoveringFK`, `seedTableForeignKeyInds` | verified |
| Inclusion facts seeded on a table reference (`reference.ts` :227) | `seedTableForeignKeyInds` | verified |
| At-most-one match (`checkFkPkAlignment`, `key-utils.ts` :582: LEFT / RIGHT join elimination, `atMostOne-left`, join key inference) | the parent key's uniqueness | not gated — it does not depend on the foreign key holding |
| CHECK lifted into functional dependencies, equivalences, constant bindings and domains (`reference.ts` :147; consumed by `ruleFilterContradiction`) | `getTrustedCheckExtraction` | verified |
| Lens prover CHECK domains (`lens-prover.ts` :1170, :1249) | `getTrustedCheckExtraction` | verified |
| Lens existence-anchor inclusion facts (`lens-compiler.ts` :926) | the mapping advertisement | not gated — a different declarant's promise |

So: `lookupCoveringFK` skips an unverified foreign key in its loop (:123) and `seedTableForeignKeyInds` in its (:217); `getTrustedCheckExtraction` extracts from the verified checks only. The check-extraction cache is keyed by the table record, which a state change replaces, so it stays sound. The module flags keep their blanket effect until `constraint-trust-retire-module-wide-flags`.

**A foreign key's state lives on the child's constraint**, but an orphan can be made from either side: a child insert or update, or a parent delete or key update. A parent-side unchecked write therefore changes the state of every foreign key that references the parent (the schema manager's reverse foreign-key index finds them).

**Plan-time detection of "written with checking off" is wrong in both directions.** The `foreign_keys` option has no change handler and does not invalidate prepared plans; the child-side checks are baked into the plan when it is built (`insert.ts` :1003 and :500, `update.ts` :278), the parent-side ones re-read the option at run time (`runtime/foreign-key-actions.ts` :74 :222 :394, `fk-statement-batch.ts` :150 :269 :330). A plan built with the option on still checks after it is turned off, and one built with it off still does not check after it is turned on.

**Validation no longer needs the catalog swap.** `validateForeignKeyOverExistingRows` and `validateChecksOverExistingRows` scan against a catalog record with the constraint stripped, because the optimizer would otherwise fold the scan away using the very constraint under test (`materialized-view-helpers.ts` :1074-1081, `import-verify.ts` :67-76, and the ordering in `add-constraint.ts`). A constraint that is unverified is not folded on, so a validator marks it unverified, scans, and marks it verified on success.

**Stored catalogs hold generated DDL text only**, so the state is lost on reopen unless it is stored beside it. The store module already keeps non-DDL records under `\x00meta\x00{name}` keys (`clean_shutdown`, `stale_mvs`) and already listens to `table_modified`.

## Open — to design in this plan

1. **Where the engine marks a foreign key unverified for its own writes.** Candidate: at the start of each executed INSERT / UPDATE / DELETE statement in the DML executor, when the statement's plan carries no foreign-key checks for a table that has foreign keys (child side) or is referenced by some (parent side), mark those foreign keys unverified before the first row is written. It is per statement, runs under the execution lock, and reads what the plan actually does instead of the option's current value. It needs a plan-level fact "this plan enforces foreign keys" that does not exist yet. Also covered by the same rule or its own arm: `alter table … add constraint … foreign key` and `add column … references` while the option is off (declared with no scan, `constraint-builder.ts` :754), the `apply schema` unwind that re-adds a constraint with `restoring: true` (it must restore the state the constraint had), and the ALTER PRIMARY KEY row copy (`skipRowChecks`; the state carries across, the rows are the same rows).
2. **How native modules keep the state across their own ALTERs.** The memory module builds each `alterTable` result from its own schema copy, so a state the engine set on the catalog record is dropped at the table's next ALTER (the limit recorded by the prereq). Candidates: the engine carries forward the state of every constraint an ALTER did not touch when the module's returned schema is silent about it (`undefined` = "module says nothing", `false` = "module asserts verified"); or memory and store adopt the announced record as the store already does for later ALTER results. Pick one rule for all three kinds, and state who is the authority for a table's state.
3. **`drop maintained` with unverified columns** currently refuses when a violating row is stored (`declared-vs-verified-shape-checks-compare-declarations`). Once a plain table can hold the state durably, detach carries `derivation.unverifiedNotNull` onto the columns instead.
4. **The ingestion seam.** `ingestExternalRowChanges` / `ingestExternalRowWrite` trust the caller. Decide between: the caller reports through `setConstraintVerification` (a documented obligation, nothing built); an option on the call naming what the rows were not checked against; or the seam marking every constraint of each written table unverified. The third is safe by construction and costs every replicated table its constraint-based optimizations until something validates; `quereus-sync` is the in-tree caller (`sync/store-adapter.ts` :245).
5. **CHECK violators at native modules.** With the CHECK flag off, the engine scans on `add constraint … check`, so a native CHECK starts verified. Enumerate the paths that can store a row without evaluating a declared CHECK (ingestion; any `skipRowChecks` path) and give each the same treatment as the foreign-key paths.
6. **Reporting.** `foreign_key_info` and `check_constraint_info` (`func/builtins/schema.ts` :291, :435) and `table_info` are where a user would look to see why an optimization stopped. Decide whether each gains a column, weighing every sqllogic file that prints those functions' rows.
7. **UNIQUE** is not in scope. Lamina's ticket notes a UNIQUE added over existing duplicates may be grandfathered there and that it has not examined whether the planner then draws a wrong conclusion. If it does, that is a fourth kind for this state; file it when there is a reproduction.

## Design constraints (carry into the implement tickets)

- One state, one way to change it: `setConstraintVerification`. Do NOT add a second mechanism for engine-originated changes.
- Mark before the unchecked row is written, inside the same hold of the execution lock (the prereq's guarantee 3).
- Decide from what was actually done to the rows, not from the option's value at some other time, and not from a table's history.
- Never refuse a write, a schema change or an import because of the state.
- Keep the state out of DDL, the catalog comparison, the schema hash and sync. Do NOT persist it as a constraint tag: tags are user-editable, compared by `apply schema`, and travel in DDL.
- When the answer is unknown, it is unverified.
- Do NOT remove the three module flags here.

## Tests and docs that will change, by file

- `test/optimizer/fk-trust-gated-by-capability.spec.ts` (creates orphans with `pragma foreign_keys = false`; today the control cases show the orphan leaking — after this they must show correct answers on the plain memory module), `test/optimizer/check-fold-gated-by-capability.spec.ts`, `test/alter-add-constraint.spec.ts` (:221 "skips validation when pragma foreign_keys = false", :613), `test/maintained-table-refresh-revalidation.spec.ts` (:224), `test/runtime/maintained-parent-fk.spec.ts` (:274), `test/apply-schema-restore.spec.ts` (:882), `test/property.spec.ts` (17 sites from :5349 that switch foreign keys off to create dangling child rows), and the logic files that switch the option off: 41-foreign-keys, 41.1, 41.2.4, 41.4, 41.8, 41.10.3, 41.16, 43.3, 47.3, 47.5, 50.4, 51.8, 93.4, 06.4.3, 06.4.4, 103.1. `packages/quereus-bundle` import tests; `packages/quereus-store/test/fk-collation-conflict-reopen.spec.ts` (:78).
- `docs/invariants.md` OPT-059 is rewritten around a verified foreign key (the register has 13 words of room: see `tickets/blocked/invariant-register-outgrows-word-cap.md`). `docs/optimizer-fd.md` has 176 words of room: move text, do not add. Also `docs/module-capabilities.md`, `docs/sql-alter.md` (:116, :136), `docs/mv-constraints.md` (:33, :64), `docs/bundle.md` (:175-177), `docs/determinism.md` (:267), `docs/optimizer-joins.md` (:213), `docs/optimizer-rule-families.md` (:187, :195), `docs/optimizer-rules.md` (:43), `docs/mv-maintenance.md` (:57).

## TODO

- Settle open points 1–6; route any the architecture cannot settle to `blocked/`.
- Emit implement tickets, chained: the state and its two readers; engine-side marking for writes and DDL; validators that mark and re-verify (after `constraint-trust-how-a-constraint-is-verified-again` is answered); persistence (after `constraint-trust-foreign-keys-of-databases-written-before-trust-state` is answered).
- Retire `tickets/backlog/bug-optimizer-trusts-foreign-keys-written-with-enforcement-off.md` into the implement ticket that makes its reproduction pass, keeping the reproduction as that ticket's test.
