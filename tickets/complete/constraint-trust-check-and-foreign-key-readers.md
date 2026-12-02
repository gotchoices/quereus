description: The engine can now record, for each CHECK and each foreign key, that the rows stored now are not known to satisfy it, and the query optimizer relies only on the ones known to hold. The new state, how it is changed, the two optimizer gates that read it, and the three introspection columns that report it were reviewed and shipped.
prereq: constraint-trust-not-null-state-per-column
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/schema/table.ts (`RowConstraintSchema.unverified`, `ForeignKeyConstraintSchema.unverified`)
  - packages/quereus/src/schema/constraint-verification.ts (`tableAfterVerificationChange`, `tableAfterMarkingUnverified`, `foreignKeyMarkPending`)
  - packages/quereus/src/schema/manager.ts (`setConstraintVerification`, `_markConstraintsUnverified`, `_markForeignKeysUnverified`, `commitVerificationChange`)
  - packages/quereus/src/planner/util/ind-utils.ts (`foreignKeyTrusted`)
  - packages/quereus/src/planner/analysis/check-extraction.ts (`checkTrusted`)
  - packages/quereus/src/func/builtins/schema.ts (`table_info.notnull_verified`, `foreign_key_info.verified`, `check_constraint_info.verified`)
  - packages/quereus/test/constraint-verification.spec.ts
  - docs/module-capabilities.md, docs/invariants.md (OPT-059), docs/optimizer-fd.md, docs/functions.md, docs/optimizer-rule-families.md, docs/optimizer-rules.md, docs/optimizer-joins.md, docs/mv-constraints.md, docs/mv-maintenance.md
----
First implement step of `constraint-trust-check-and-foreign-key-state` (direction decided by Nathan Allan, 2026-12-01: keep "declared" apart from "verified"). Implemented in `ticket(implement): constraint-trust-check-and-foreign-key-readers`.

## What shipped

- **State.** `readonly unverified?: true` on `RowConstraintSchema` (CHECK) and on the child's `ForeignKeyConstraintSchema`. Absent means verified; the helpers strip the field when verifying.
- **Public change.** `ConstraintVerificationChange` takes `notNull`, `checks` and `foreignKeys` maps (case-insensitive names). `tableAfterVerificationChange` resolves every name first (unknown → `MISUSE`, nothing changed), then applies all edits in one pass; `setConstraintVerification` commits one catalog-only swap and one `table_modified`, or nothing for a no-op.
- **Engine-internal marking.** `SchemaManager._markConstraintsUnverified(schema, table, { checks?, foreignKeys? })` resolves each object against the live record (named → by name; unnamed → identity, else every body match; unresolved → skipped and logged). `_markForeignKeysUnverified(refs)` pre-checks with `foreignKeyMarkPending` (no allocation on the all-done path) and groups per child table. No caller yet; the follow-ups (`constraint-trust-marks-unchecked-dml-writes`, `constraint-trust-marks-unchecked-maintenance-writes`, `constraint-trust-alter-carries-and-marks-state`) add them.
- **Gates.** `foreignKeyTrusted` (not unverified, neither side's module permits orphans) is the single test in `lookupCoveringFK` and `seedTableForeignKeyInds`. `checkTrusted` (not unverified, module does not permit grandfathered CHECK violators); `getCheckExtraction` extracts only from verified CHECKs, cached per table record.
- **Reporting.** `table_info.notnull_verified`, `foreign_key_info.verified`, `check_constraint_info.verified` report each predicate's answer.

## Review findings

**Read first:** the full implement diff (source, tests, docs), then the handoff.

**Correctness — checked, nothing found.**
- Every planner reader of FK existence goes through `foreignKeyTrusted`: grepped all `foreignKeys` readers under `planner/` and `schema/lens-*`. The remaining ones are enforcement (`foreign-key-builder.ts`, `write-site-analysis.ts`), write routing over join views (`mutation/multi-source.ts`), selectivity (`stats/catalog-stats.ts`), at-most-one alignment (`key-utils.ts` `checkFkPkAlignment`, correctly ungated), and lens basis-FK matching — all draw no existence fact about stored rows, as module-capabilities.md lists.
- Every planner reader of CHECK facts goes through `getTrustedCheckExtraction` (including both lens-prover call sites); the other `checkConstraints` readers are enforcement, DDL, naming or rewriting. No direct read of either capability flag remains outside the two predicates (plus the write-side `add-constraint.ts` skip, which is the other half of the CHECK contract).
- Filtering CHECKs before extraction is safe: `CheckExtraction` carries column indices only, never a position in the CHECK list.
- Exclusions hold: the schema differ compares ASTs / tags, the catalog comparison picks named fields, generated DDL never reads the field, and other packages (`quereus-bundle`, `quereus-isolation`, `quereus-store`) read constraint names or bodies only.
- Edge cases in the change helpers: duplicate targets resolving to one index are no-ops on the second edit; a table without `foreignKeys` uses the frozen empty list and can only error by name; stored FKs and CHECKs always get minted names, so the unnamed path is the rare one.

**Major — none.** No finding met the filing bar.

**Minor — fixed inline.**
- Docs still described the FK gate as capability-only (and the `permitsOrphanedForeignKeyRows` row still said the producers "return the empty answer"). Updated `docs/module-capabilities.md`, `docs/optimizer-rule-families.md` (two places), `docs/optimizer-rules.md`, `docs/optimizer-joins.md`, `docs/mv-constraints.md`, `docs/mv-maintenance.md` to say the FK is skipped when marked unverified or either module permits orphans.

**Tripwires.**
- A named marking target resolves by name only, so one renamed after capture is skipped. Unreachable today (rename is DDL that drops plans and cannot interleave a running statement). Parked as a `NOTE:` in `visitLiveMatches`, `schema/constraint-verification.ts`.

**Tests.** The four new/extended specs each pin a contract with real branching (FK fold toggling and re-folding, CHECK fold stop, `MISUSE` refusals, stale/unnamed/dropped resolution) and are kept; none restate the implementation. No test added: `_markForeignKeysUnverified` / `foreignKeyMarkPending` get their first callers and tests in the marking follow-ups, which is the right layer.

**Hygiene.** Pre-existing: in `check-extraction.ts` the JSDoc for `extractCheckConstraints` sits above the cache declaration instead of the function; not touched by this change, left alone. File sizes unchanged in kind; comments in the diff state why, not what.

**Known gaps carried from implement (unchanged, owned by follow-ups):** memory/store `alterTable` results drop the fields (`constraint-trust-alter-carries-and-marks-state`); `foreign_keys = off` writes still leave FKs trusted (`constraint-trust-marks-unchecked-dml-writes`). `docs/invariants.md` is 30 words from its cap.

**Validation.** `corepack yarn lint` (packages/quereus), `corepack yarn docs:check`, `corepack yarn test` (all workspaces) pass after the review edits.
