description: Schema changes now keep the record of which NOT NULL, CHECK and foreign-key rules the stored rows are known to satisfy, instead of forgetting it at the next ALTER, and the schema changes that let unchecked rows in (a foreign key added while checking is off, a constraint put back by a failed apply, a column whose type or collation changes, a primary-key rebuild) record that the affected rules may not hold.
prereq: constraint-trust-check-and-foreign-key-readers
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/schema/constraint-verification.ts (new `carryConstraintVerification`, `UnscannedByChange`, `columnRecompared`; private helpers below them)
  - packages/quereus/src/runtime/emit/alter-table.ts (`carryOntoAlterResult`, `unscannedAddedConstraint` near the top; every arm's registration; `markForeignKeysReferencingColumn` beside `alterColumnEventValueRemap`; shadow-rebuild carry in `rebuildTableWithNewShape`)
  - packages/quereus/src/runtime/emit/add-constraint.ts (module-routed arm and engine-side CHECK fallback)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`reshapeThroughModule`; attach, in-place reshape and rename-shift sites)
  - packages/quereus/test/constraint-verification.spec.ts, test/alter-add-constraint.spec.ts, test/apply-schema-restore.spec.ts, test/logic/41.7-alter-column-collate.sqllogic
  - docs/module-capabilities.md, docs/module-authoring-schema-changes.md, docs/sql-alter.md, docs/schema-undo-plan.md
----
Fourth step of `constraint-trust-check-and-foreign-key-state`. Two problems at one seam: where the engine registers the table record a module's `alterTable` (or `alterTags`) returns.

## What was built

**The carry.** `carryConstraintVerification(live, result, change?, unscanned?)` (`schema/constraint-verification.ts`). The registered record is the authority between changes; a module's answer is authoritative only for what the change established. For each NOT NULL column, CHECK and foreign key of `result`: unverified if `result` says so, or if its declared counterpart in `live` is unverified (matched by name, through the change's own `renameColumn` / `renameConstraint` mapping), or if `unscanned` covers it; otherwise verified. "Re-established" items need no special case: an added column / constraint has no counterpart in `live`, and `set not null` re-establishes only when the live column was not NOT NULL (both modules skip the scan when it already was, so a set-not-null on an already-NOT-NULL unverified column keeps the doubt). Returns `result` itself when nothing differs (edits are allocated lazily). Unnamed constraints fall back to the body matching `_markConstraintsUnverified` uses (every stored constraint is named in practice; `NOTE:` at `heldUnverified`). The declined alternative (each module adopting the registered record) is a `NOTE:` on the function.

**Sites** (every `\.alterTable(` under `src/runtime/emit`, plus `alterTags`):
- `carryOntoAlterResult(db, tableSchema, returned, change, unscanned?)` reads the live record *after* the module returned, so a `setConstraintVerification` the module makes inside its `alterTable` counts. Used by rename column, add column (column-only answer), drop column, drop / rename constraint, alter column, native alter primary key, the module tag edit (`change` undefined), and the module-routed ADD CONSTRAINT.
- ADD COLUMN's inline constraint installs thread the carry through `current` (base = the previous answer), since nothing is registered between them.
- Maintained-table reshape ops go through `reshapeThroughModule` (carry from the previous record; no column-value marks because the reshape re-checks declared constraints under the previewed attributes). The attach site's `current` now starts at `maintained` (the live record) instead of the plan-time `table`; it is only read after an op replaced it.
- Revert paths (`revertAddColumn`) register the original record, so need nothing.

**Marks.**
- `unscannedAddedConstraint(db, kind, storedName, restoring)`: a foreign key while `foreign_keys` is off; any CHECK / FK when `restoring` (unwind). Used by the module-routed ADD CONSTRAINT, the engine-side CHECK fallback (unwind only), and ADD COLUMN's inline installs (`restoring` false: those are scanned by the module). The unwind accepted-tradeoff `NOTE:` is on this function.
- Retype / recollate (`runAlterColumn`): `columnRecompared(before, after)` — logical type identity differs (the same test `alterColumnEventValueRemap` uses for an alias retype) or normalized collation differs. Then `recomparedColumns` marks every own CHECK whose expression names the column (depth-blind bare-name walk via `traverseAst`, so it errs toward marking) and every own FK whose child columns include it; after registration, `markForeignKeysReferencingColumn` marks FKs on any table whose parent columns include it (explicit list, or the primary key when none) through `_markForeignKeysUnverified`.
- Shadow rebuild (`rebuildTableWithNewShape`): after the rename, `carryConstraintVerification(original, rebuilt)` is registered before the existing `table_modified` announcement (one swap, no extra event).

## Verified

- HEAD's wrong result reproduced before marking: on `check (x in ('a','b'))` over `'A'` under NOCASE, `set collate binary` then forcing the CHECK back to verified (HEAD's state) makes `select count(*) … where x = 'A'` return 0 although the row exists; with the change it is 1 and `check_constraint_info.verified = 0`. Also checked by hand: a converting retype marks; an alias retype (`varchar(20)` over TEXT) does not.
- `corepack yarn test` (all workspaces, after `tsc -b tsconfig.build.json` so the store tests see the new engine) — all pass; `corepack yarn lint` in packages/quereus clean; the new 41.7 §6 also run under `--store`. `packages/quereus-store/test/fk-collation-conflict-reopen.spec.ts` passes.

## Tests added

- `constraint-verification.spec.ts` "keeps a set state across later ALTERs the memory module answers from its own copy" — the lifted limit: host-set FK + NOT NULL doubt survives add column, rename constraint, rename column; `set not null` on another column leaves it; the newly tightened column reads verified.
- `alter-add-constraint.spec.ts` "skips validation when pragma foreign_keys = false, and registers the key unverified" (extended) — FK added with the option off reports `verified = 0`, and the anti-join still counts the orphan after the option is back on.
- `apply-schema-restore.spec.ts` "a one-step plan over a foreign key orphan still rebuilds and keeps its rows" (extended) — the shadow-rebuilt table keeps the FK unverified (marked in setup with `setConstraintVerification`, since `constraint-trust-marks-unchecked-dml-writes` has not landed; idempotent once it does).
- `test/logic/41.7-alter-column-collate.sqllogic` §6 — recollate marks the own CHECK and the query finds the row; recollating a referenced column marks the child table's FK and the anti-join finds the orphan. Runs on memory and store.

## Known gaps / for the reviewer

- **Not tested:** the unwind-restore marking (`restoring`), the native ALTER PRIMARY KEY carry, the reshape carry, and the `alterTags` carry. All go through the same helper; the unwind arm is a two-branch function.
- **No debug assertion at `Schema.addTable`** (the ticket suggested one if cheap): it cannot tell a legitimate clear (`setConstraintVerification(…, true)`, which also registers through `addTable`) from a dropped state without knowing the caller. Coverage is by inspection of the `\.alterTable(` grep.
- **Unwind re-attach with a reshape:** during an unwind, `attachMaintainedDerivation` skips `validateDeclaredConstraintsOverContents`, yet its reshape ops carry without the retype / recollate marks. Narrow (an unwind re-attach whose shape changes type or collation); not addressed.
- **Over-marking, by design:** an inline `add column … references` with `foreign_keys` off is marked even when every new value is NULL; a CHECK that merely mentions a like-named column in a subquery, or a context variable of that name, is marked on retype / recollate; a module answer carrying a logical type object equal to but not identical with the old one would mark.
- **Not marked:** CHECKs on *other* tables that read the recollated column through a subquery (the optimizer never lifts subquery CHECKs, so nothing relies on them).
- **Pre-existing bug found and filed:** `tickets/backlog/bug-alter-column-collate-breaks-foreign-key-collation-pairing.md` — `set collate` on a column paired with an explicitly-collated FK column leaves the FK unenforceable (every child write errors). The new 41.7 case avoids that shape by leaving the child column's collation implicit.
- `permitsGrandfatheredCheckViolators` (CHECK added without the engine's scan) is unchanged here; `constraint-trust-retire-module-wide-flags` owns it.
