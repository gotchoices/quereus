description: Schema changes now keep the record of which NOT NULL, CHECK and foreign-key rules the stored rows are known to satisfy, instead of forgetting it at the next ALTER, and the schema changes that let unchecked rows in (a foreign key added while checking is off, a constraint put back by a failed apply, a column whose type or collation changes, a primary-key rebuild) record that the affected rules may not hold.
prereq: constraint-trust-check-and-foreign-key-readers
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/schema/constraint-verification.ts (`carryConstraintVerification`, `UnscannedByChange`, `columnRecompared`)
  - packages/quereus/src/runtime/emit/alter-table.ts (`carryOntoAlterResult`, `unscannedAddedConstraint`, `markForeignKeysReferencingColumn`, shadow-rebuild carry in `rebuildTableWithNewShape`)
  - packages/quereus/src/runtime/emit/add-constraint.ts
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`reshapeThroughModule`)
  - packages/quereus/test/constraint-verification.spec.ts, test/alter-add-constraint.spec.ts, test/apply-schema-restore.spec.ts, test/logic/41.7-alter-column-collate.sqllogic
  - docs/module-capabilities.md, docs/module-authoring-schema-changes.md, docs/sql-alter.md, docs/schema-undo-plan.md
----
Fourth step of `constraint-trust-check-and-foreign-key-state`.

## What was built

- **The carry.** Every module `alterTable` / `alterTags` answer is passed through `carryConstraintVerification(live, result, change?, unscanned?)` before it is registered. The registered record is the authority between changes: an item it holds unverified stays unverified unless the change re-established it (added constraint, added column, NOT NULL newly set). Items are matched by name, through the change's own rename. `carryOntoAlterResult` reads the live record after the module returns, so a `setConstraintVerification` the module makes inside `alterTable` counts. ADD COLUMN's inline constraint installs and the maintained-table reshape ops thread the carry through their intermediate answers.
- **Marks.** A foreign key added with `foreign_keys` off (ADD CONSTRAINT and ADD COLUMN … REFERENCES); any CHECK / foreign key restored by a failed `apply schema`'s unwind (accepted-tradeoff `NOTE:` on `unscannedAddedConstraint`); a converting retype or a recollation marks the table's CHECKs that name the column, its foreign keys over the column, and every foreign key on any table that references the column (`markForeignKeysReferencingColumn`); the shadow-table primary-key rebuild applies the original record's state to the rebuilt table.
- Docs: module-capabilities.md § Constraint verification state (what schema changes mark; the carry's three rules), module-authoring-schema-changes.md (an answer can add doubt, not clear it), sql-alter.md (FK with the option off; retype / recollate; shadow rebuild), schema-undo-plan.md (restored constraints come back unverified).

## Review findings

Read the implement diff (`ticket(implement): constraint-trust-alter-carries-and-marks-state`) before the handoff, then probed it with throwaway specs and sqllogic files (deleted) on memory and on `--store`.

**Checked and correct (no change):**
- Every `\.alterTable(` / `.alterTags(` site under `src/runtime/emit` routes its answer through the carry; `revertAddColumn` registers the original record; `renameTable` takes no answer (spreads the registered record).
- Rename mapping: `renameColumn` and `renameConstraint` map new → old name; a rename's target name is free, so no other item can match the old name. Auto-named constraints (`_fk_c_pid`, `_check_pid`) keep their names across rename column, drop column, ALTER PRIMARY KEY and retype, and their state carried through all four (probed).
- No over-marking on non-type ALTERs on memory: `set default`, `drop default`, `set collate` to the same collation and `set data type` to the same type left a CHECK verified for integer, text, real, blob, date, datetime, json, boolean, varchar(20), numeric and any.
- Recompare marking: a self-referencing foreign key whose parent column is recollated is marked and the anti-join finds the orphan; a foreign key declared without parent columns is marked when the referenced primary-key column is recollated. Both pass on memory and store.
- Unwind restore: after a failed `apply schema` that dropped then re-added a CHECK and a foreign key, both come back `verified = 0`, the untouched sibling CHECK stays 1. Previously untested; pinned (below).
- ADD COLUMN inline installs pass `restoring` false: ADD COLUMN has no unwind stand-down, so its inline CHECK is validated (literal-default scan or per-row backfill hook) and its FK scan is gated only by `foreign_keys`, which `unscannedAddedConstraint` covers.
- Maintained-table attach: `current` starting at `maintained` is read only after an op replaced it (`restoreReshaped(current)` is guarded by `moduleMutated`).
- Unwind re-attach with a reshape (raised by the implementer as a gap): the unwind re-derives the rows the table held before the apply, and the carry keeps every unverified mark through both the forward and reverse reshape, so a state the rows earned before the apply is still accurate. Not a defect; no action.

**Found and fixed:**
- Shadow rebuild carried from the plan-time `tableSchema`, while every other arm carries from the live record (`carryOntoAlterResult`), which also counts a state set by the module's refused `alterTable` call. `rebuildTableWithNewShape` now reads the registered record before the rebuild and carries from it.
- Alias retype marks on `--store`: `text` → `varchar(30)` marked a verified CHECK when run against the store. Cause: the `--store` logic tests load the store against the built engine package, so the store's answer carries a TEXT logical type that is equal to but not the same object as the engine's, and `columnRecompared` compares by identity (the type registry's stated design). Production loads one engine copy, and the direction is safe (marks, never clears). Recorded as a tripwire `NOTE:` at `columnRecompared` (compare by registered name if a supported deployment ever loads two engine copies).

**Tests:** kept all four implementer tests — each pins a documented contract with branching (the carry across ALTERs, the `foreign_keys`-off mark, the rebuild carry, the recollate wrong-result repro). Added one assertion to `apply-schema-restore.spec.ts` "CHECK: the old rule is back and still enforced": the restored CHECK reads `verified = 0`, its sibling 1 (the schema-undo-plan.md contract was unverified). No test for the `alterTags` or native ALTER PRIMARY KEY carry: they call the same helper with no branch of their own.

**Not changed, by design or owned elsewhere:**
- No debug assertion at `Schema.addTable` (the implementer's reasoning holds: it cannot tell a legitimate clear from a dropped state).
- Over-marking listed in the handoff (inline FK with all-NULL values while the option is off; bare-name CHECK match inside subqueries) is documented and conservative.
- `runAddCheckEngineSide` builds from the plan-time record (pre-existing; plans are dropped on `table_modified`, so it equals the live record at run time).
- `permitsGrandfatheredCheckViolators` belongs to `constraint-trust-retire-module-wide-flags`; the collation-pairing bug is already filed as `backlog/bug-alter-column-collate-breaks-foreign-key-collation-pairing`.
- Source hygiene: `alter-table.ts` is 3029 lines (`wc -l`), pre-existing; this change added about 60. Not split here.

**Validation:** `corepack yarn lint` in packages/quereus exits 0; `corepack yarn workspace @quereus/quereus test` 11249 passing, 23 pending, 0 failing; `node test-runner.mjs --store --grep 41.7` 10 passing.
