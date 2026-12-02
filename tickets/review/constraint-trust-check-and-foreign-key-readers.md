description: The engine can now record, for each CHECK and each foreign key, that the rows stored now are not known to satisfy it, and the query optimizer relies only on the ones known to hold. Review the new state, how it is changed, the two optimizer gates that read it, and the three introspection columns that report it.
prereq: constraint-trust-not-null-state-per-column
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/schema/table.ts (`RowConstraintSchema.unverified`, `ForeignKeyConstraintSchema.unverified`)
  - packages/quereus/src/schema/constraint-verification.ts (`tableAfterVerificationChange`, `tableAfterMarkingUnverified`, `foreignKeyMarkPending`)
  - packages/quereus/src/schema/manager.ts (`setConstraintVerification`, `_markConstraintsUnverified`, `_markForeignKeysUnverified`, `commitVerificationChange` ~:1040-1120)
  - packages/quereus/src/planner/util/ind-utils.ts (`foreignKeyTrusted`, used in `lookupCoveringFK` and `seedTableForeignKeyInds`)
  - packages/quereus/src/planner/analysis/check-extraction.ts (`checkTrusted`, `getCheckExtraction` filters verified CHECKs)
  - packages/quereus/src/func/builtins/schema.ts (`table_info.notnull_verified`, `foreign_key_info.verified`, `check_constraint_info.verified`)
  - packages/quereus/src/vtab/capabilities.ts, planner/nodes/reference.ts, planner/analysis/coverage-prover.ts, planner/rules/join/rule-fanout-lookup-join.ts (comments only)
  - packages/quereus/test/constraint-verification.spec.ts
  - docs/module-capabilities.md (§ Constraint verification state, the two flag rows), docs/invariants.md (OPT-059), docs/optimizer-fd.md, docs/functions.md; OPT-059 anchor updated in docs/mv-constraints.md, docs/mv-maintenance.md, docs/optimizer-rule-families.md
----
First implement step of `constraint-trust-check-and-foreign-key-state` (direction decided by Nathan Allan, 2026-12-01: keep "declared" apart from "verified"). Extends the per-column NOT NULL verification state from the prereq to CHECK and foreign-key constraints and switches the two places the optimizer grants trust. Nothing in the engine marks a constraint yet; the follow-ups do (`constraint-trust-marks-unchecked-dml-writes`, `constraint-trust-marks-unchecked-maintenance-writes`, `constraint-trust-alter-carries-and-marks-state`).

## What was built

**State.** `readonly unverified?: true` on `RowConstraintSchema` (CHECK) and `ForeignKeyConstraintSchema` (on the child's constraint). Absent means verified; a verified constraint carries no field (the helper strips it, as for `notNullUnverified`).

**Public change.** `ConstraintVerificationChange` gains `checks` and `foreignKeys` maps keyed by stored constraint name (case-insensitive). `tableAfterVerificationChange(table, change)` replaces `columnsAfterVerificationChange`: it resolves every name to a position first (unknown name → `MISUSE`, nothing computed), then applies all edits in one pass; only changed objects are new; `undefined` when nothing differs. `setConstraintVerification` commits through `commitCatalogOnlyTableSwap`: one swap, one `table_modified`, whatever the mix.

**Engine-internal marking.** `SchemaManager._markConstraintsUnverified(schema, table, { checks?, foreignKeys? })` resolves each object against the live record: by stored name; an unnamed one by identity, else by body (every body match, so an identical duplicate is not left vouching for the fact). Unresolved targets and a missing table are skipped with a debug log. Nothing is allocated or announced when every resolved target is already unverified. `SchemaManager._markForeignKeysUnverified(refs)` takes `{ childTable, fk }` pairs (the `ReferencingForeignKey` shape `getReferencingForeignKeys` returns), pre-checks each with `foreignKeyMarkPending` (no allocation on the all-done path), groups the pending ones by live child record, and calls the marking entry once per child table. It is a SchemaManager method, not the free function `markForeignKeysUnverified(db, …)` the plan sketched; the two follow-up tickets' text now names the method.

**Gates.** `foreignKeyTrusted(child, fk, parent | undefined, childModule?, parentModule?)` = not `unverified` AND neither module permits orphans. `lookupCoveringFK` and `seedTableForeignKeyInds` now apply it per FK; the old whole-function short-circuit on the child module's flag is gone (same result, one predicate). `checkTrusted(table, check, module?)` = not `unverified` AND the module does not permit grandfathered violators; `getCheckExtraction` extracts from `checkConstraints.filter(verified)` (cache still keyed by the table record, which every change replaces) and `getTrustedCheckExtraction` keeps the module gate outside the cache.

**Reporting.** Trailing columns: `table_info.notnull_verified` (1/0 from `columnNeverNullOnRead` for a NOT NULL column, NULL otherwise), `foreign_key_info.verified` (from `foreignKeyTrusted`; the parent is resolved once per FK and shared with the `to` column lookup), `check_constraint_info.verified` (from `checkTrusted`). The only `select *` readers compare equal-state databases or query a missing table.

## Checked by inspection (no code change)

- **Reverse FK index** (`getReferencingForeignKeys`): the constructor's self-subscribed listener clears it on every `table_modified`, so after a verification swap it rebuilds from the live record.
- **Exclusions**: `catalogConstraints` (`schema/catalog.ts` ~:390) builds entries from name, tags, canonical DDL and body AST only; the schema hasher works from declared ASTs; generated DDL never reads the field. The existing round-trip specs pass.
- **Lens re-proof / maintained tables**: both go through `getTrustedCheckExtraction` / the producers and re-plan on the record swap (the prereq's mechanism, unchanged).
- **Self-referencing and cross-schema FKs**: the state sits on the child's FK; parent resolution is unchanged. Body matching treats an absent `referencedSchema` as the child's own schema.

## Tests added (test/constraint-verification.spec.ts)

- `an unverified foreign key stops the anti-join fold` — a statement prepared before the mark folds `not exists` to an empty relation; after marking the FK unverified it re-plans with the join; `foreign_key_info('c').verified = 0`; marking it verified again restores the fold. This is now OPT-059's guard.
- `an unverified CHECK no longer folds a contradicting filter` — `where n <= 0` over `check (n > 0)` stops folding; `check_constraint_info('k').verified = 0`.
- `announces nothing for a no-op, and refuses a constraint the table does not declare` — extended with an unknown CHECK name and an unknown FK name (`MISUSE`).
- `marks a stale or unnamed foreign key on the live record, and skips one that was dropped` — the one cheap unit check for the resolution order in `_markConstraintsUnverified` (unnamed stale copy → body match; a name no longer on the table → skipped).

Validation: `corepack yarn lint` (packages/quereus), `corepack yarn docs:check`, `corepack yarn test` (all workspaces) pass.

## Known gaps / things to look at

- `_markForeignKeysUnverified` and `foreignKeyMarkPending` have no direct test; their first callers (and tests) arrive with `constraint-trust-marks-unchecked-dml-writes` / `-maintenance-writes`.
- A **named** target resolves by name only. If a constraint is renamed between the time a caller captured it and the mark, the mark is skipped (logged). A rename is DDL, which replaces the record and drops plans; this matters only if a caller holds a constraint object across a rename. Judge whether an identity/body fallback for named targets is warranted.
- CHECK body matching compares `expressionToString` output, so two CHECKs with the same printed text but different operation masks both get marked (conservative).
- The memory and store modules still rebuild their `alterTable` results without the new fields, so a mark does not survive that table's next module-routed ALTER. Documented in module-capabilities.md; fixed by `constraint-trust-alter-carries-and-marks-state`.
- Until the marking follow-ups land, `foreign_keys = off` writes still leave FKs trusted (the known wrong-result reproduction lives in `constraint-trust-marks-unchecked-dml-writes`).
- Docs: invariants.md is 30 words from its cap (OPT-059 shrank); optimizer-fd.md net −10 words.
