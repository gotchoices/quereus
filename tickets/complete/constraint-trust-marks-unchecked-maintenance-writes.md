description: Tables kept up to date automatically from other tables now record their foreign keys as possibly broken when they receive unchecked rows (or lose a referenced row) while foreign-key checking is switched off, as ordinary statements already do.
architecture: docs/mv-constraints.md
files:
  - packages/quereus/src/core/derived-row-validator.ts (`DerivedRowConstraintValidator.foreignKeys`, the mark at the top of `validateDerivedRowImage`)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`enforceParentSideReferentialActions`: per-change gate through `parentSideForeignKeysEnforced(…, 'all', …)`)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`ParentSideFkWork` gains `'all'`, `keysCoveredBy`)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`markForeignKeysUnscanned`; call in `attachMaintainedDerivation` before the reconcile cascade)
  - packages/quereus/src/runtime/emit/materialized-view.ts (`rebuildAndPropagate`: call after re-registration, before `_propagateRefreshChanges`)
  - packages/quereus/src/core/database-materialized-views.ts (NOTE in `maintainRowTime` only)
  - packages/quereus/test/logic/51.8-maintained-table-declared-constraints.sqllogic (section 3), packages/quereus/test/runtime/maintained-parent-fk.spec.ts, packages/quereus/test/maintained-table-refresh-revalidation.spec.ts
  - docs/mv-constraints.md, docs/module-capabilities.md, docs/mv-schema-change.md, docs/mv-maintenance.md
----
Third step of `constraint-trust-check-and-foreign-key-state`. The maintenance engine writes maintained tables (`create table … maintained as select …`, materialized views included). With `foreign_keys` off it skipped foreign-key work in three places, and each now marks unverified the keys it skipped, as user DML has done since `constraint-trust-marks-unchecked-dml-writes`:

- **Child side, row-time.** `validateDerivedRowImage` marks the table's own foreign keys (`validator.foreignKeys`, the keys behind its `fk-child` checks). This runs after the backing write and before the row cascades to tables maintained from it.
- **Parent side, row-time.** `enforceParentSideReferentialActions` gates each delete or update change through `parentSideForeignKeysEnforced(…, 'all', …)`. This marks the inbound keys the change can orphan, then skips both engine calls.
- **Bulk (create-fill, attach reconcile, refresh).** `markForeignKeysUnscanned` marks every foreign key of the table. It runs once the final record is registered and before the operation's changes cascade. The review narrowed it to operations that wrote at least one row.

CHECKs need nothing, because maintenance evaluates them whatever the option says. Implementation detail is in the commit `ticket(implement): constraint-trust-marks-unchecked-maintenance-writes`. Current behaviour is documented in docs/module-capabilities.md § What unchecked maintenance marks.

## Review findings

**What was checked.**
- The implement diff was read in full, along with each mark site in context: `validateDerivedRowImage`, `enforceParentSideReferentialActions`, `markForeignKeysUnscanned` at both call sites, `_markForeignKeysUnverified` / `_markConstraintsUnverified` / `foreignKeyMarkPending`, and the maintenance manager's `table_modified` listener (`tryRecompileMaterializedViewLive`, `rebuildConstraintValidatorsFor` own-name match).
- Ordering claims, confirmed by reading `postApplyBackingChanges` → `validateDerivedChanges` → `enforceRecordAndCascade`: both row-time marks land before `maintainRowTime` cascades.
- The refresh's `live.derivation.stale = false` after the mark: the swapped record shares the derivation object, and the caller uses the returned (marked) record.
- The poisoned validator's empty `foreignKeys`: its one check throws regardless of the option.
- The NOTE's claim that visiting a consumer twice is harmless: every arm is key upsert/delete, or recompute-from-source (residual-recompute, prefix-delete, join-residual, full-rebuild). No arm applies arithmetic deltas, so the claim holds.
- Whether anything in the repo turns `foreign_keys` off internally, which would make the bulk mark fire routinely. The option defaults to on. Only `quereus-bundle` import turns it off, and only for the data load: schemas are created with the option on, and the marks during the load are the same ones the DML ticket already makes for ordinary tables.
- Docs read: mv-constraints.md, module-capabilities.md § Constraint verification state, mv-schema-change.md § A source's verification change, mv-maintenance.md :57. They reflect the change, with the two edits below.

**Found and fixed in this pass (minor).**
- The bulk mark was unconditional. A create-fill over an empty body, a refresh that changed nothing, or one that only deleted marked every foreign key unverified even though no unchecked row entered the table. That contradicts the statement rule that an execution writing no row marks nothing, and it threw away join elimination for no reason. `markForeignKeysUnscanned` now takes the realized diff and marks only when it holds an insert or update; rows the diff leaves alone keep their state. Both call sites pass `changes`, and the docs in module-capabilities.md and mv-constraints.md say so.
- The attach call site had no test (an implementer-listed gap). A block in `51.8` § 3 now creates two maintained tables with the option off: one over an empty source stays `verified = 1`, one over a source holding an orphan becomes `verified = 0`. Removing the new `changes.some(…)` line makes the first assertion fail, which I checked. The block passes on memory and store (`QUEREUS_TEST_STORE=true`).

**Found and filed (major).**
- `tickets/fix/maintained-table-attach-skips-parent-side-enforcement.md` (repro: verified). The attach reconcile's realized diff never goes through parent-side enforcement, with the option on or off. A re-attach that deletes a row another table references leaves that child orphaned: no RESTRICT error, and no mark either. With the option on the key stays verified over the orphan, so an anti-join over it is folded to a wrong 0. This predates this ticket. With the option off it is a fourth unmarked "skipped FK work" site, and its natural fix shares the pipeline refresh already uses (`propagateRefreshChanges`), so it belongs in its own ticket. docs/module-capabilities.md names the gap and the ticket.

**Tripwires.** Nothing new from review. The implementer's NOTE in `maintainRowTime` (a consumer recompiled mid-loop can be visited twice for one change; harmless while every arm is idempotent per change) was verified as above and stands.

**Considered, no change.**
- The child-side mark fires per image, even for an image whose FK columns are NULL (MATCH SIMPLE, so it cannot orphan). This matches the statement path, which marks per plan rather than per value.
- With the option off, the parent-side `'all'` gate on the trust-the-origin apply path now marks RESTRICT keys too. This is conservative, and the policy belongs to `tickets/blocked/constraint-trust-replicated-rows-at-the-ingestion-seam.md`.
- The implementer flagged a consumer whose join was eliminated at create time, which goes stale (not recompiled live) when the key is marked. Answers stay correct (stale reads re-plan the body), it is documented in mv-schema-change.md, and DML marks behave the same way. No design change is warranted.
- Marks are not transactional, as for DML. Already documented.
- Nothing marks a key verified again after a re-scan. That is `tickets/blocked/constraint-trust-how-a-constraint-is-verified-again.md`.

**Tests.** The implementer's three assertions each pin one mark site with a distinct observable, and none restates the implementation, so I kept them. The one added block is described above.

**Validation.** `corepack yarn workspace @quereus/quereus lint` and `typecheck`: clean. `corepack yarn workspace @quereus/quereus test`: 11250 passing, 23 pending. `51.8` under `QUEREUS_TEST_STORE=true`: passing.
