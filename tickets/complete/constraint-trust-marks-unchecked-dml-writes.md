description: When a statement writes rows while foreign-key checking is switched off, the engine records that the affected foreign keys may no longer hold, before the first row is written, so queries stop silently leaving out rows that have no parent.
prereq: constraint-trust-check-and-foreign-key-readers
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/planner/building/breakable-foreign-keys.ts (`breakableForeignKeys`, `ForeignKeyWrite`)
  - packages/quereus/src/planner/nodes/dml-executor-node.ts (`foreignKeysCheckedAtBuild`, `breakableForeignKeys`)
  - packages/quereus/src/planner/building/insert.ts, update.ts, delete.ts
  - packages/quereus/src/runtime/emit/dml-executor.ts (`markForeignKeysWrittenUnchecked`, called in `runWithStatementSavepoints`)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`parentSideForeignKeysEnforced`, `referencedValuesDiffer`), packages/quereus/src/runtime/fk-statement-batch.ts (`batchedForeignKeysEnforced`)
  - packages/quereus/src/schema/manager.ts (`_markForeignKeysUnverified(refs, include?)`), schema/constraint-verification.ts, schema/table.ts (`foreignKeyReferencesAnyColumn`)
  - packages/quereus/test/logic/41.20-fk-written-unchecked-is-unverified.sqllogic, packages/quereus/test/optimizer/fk-trust-gated-by-capability.spec.ts
  - docs/module-capabilities.md, docs/bundle.md, docs/sql-constraints.md, docs/usage.md, docs/runtime-dml.md, docs/determinism.md
----
Second step of `constraint-trust-check-and-foreign-key-state`. Retires the backlog bug `bug-optimizer-trusts-foreign-keys-written-with-enforcement-off` (its reproduction is the first case of 41.20).

## What was built

Each DML builder reads `foreign_keys` once and puts two facts on the `DmlExecutorNode`: `foreignKeysCheckedAtBuild` and `breakableForeignKeys` (the keys the statement can break if nothing checks them: own keys for INSERT / those over assigned columns for UPDATE; inbound keys for DELETE, for an INSERT or UPDATE that can displace a row through REPLACE or a `do update` arm, else for UPDATE those whose parent columns it assigns; none for the ALTER PRIMARY KEY row copy). At the first pulled row of an execution, `runWithStatementSavepoints` marks that list unverified unless the option was on both at build and now, before any module write or row-time maintenance. Per-row and batched parent-side runtime sites that skip work because the option is off also mark, which covers a toggle mid-statement. Full description: docs/module-capabilities.md § Constraint verification state ("What unchecked statements mark").

## Review findings

Read the diff of `ticket(implement): constraint-trust-marks-unchecked-dml-writes` first, then the handoff. Ran a throwaway probe (deleted) covering eleven write shapes plus prepare/run toggles, rollback, and drop-and-recreate of a parent.

**Fixed in this pass**

- **Over-marking by the runtime backstop (correctness/precision).** With the option off, every parent UPDATE (even of a column no key references) went through the per-row sites (`executeForeignKeyActions`, `assertNoRestrictedChildrenForParentMutation`, `assertTransitiveRestrictsForParentMutation`), which marked every inbound key of the matching action kind without regard to which columns changed. Seen in the probe: `update p set x = 5` marked both keys referencing `p`; `update p set u = 11` marked the key on `id` too. This contradicted the plan-level rule and the docs' claim that the backstop only matters for a mid-statement toggle, and it would disable folds for the rest of the session after a common bulk-maintenance pattern. Now `parentSideForeignKeysEnforced` takes the old and new rows and, for an UPDATE, marks only keys whose referenced values differ (binary comparison, so a collation-equal change still marks: errs toward marking). The batch flushes use a new `batchedForeignKeysEnforced` (in `fk-statement-batch.ts`), which marks only entries that collected a key. `_markForeignKeysUnverified` now runs `include` after the pending check, so once a key is unverified the per-row value comparison is skipped. Regression case added to 41.20 (`p4`/`c4`), which failed before the fix.
- **Capability spec lost its control (test design).** The implementer changed the three control cases (cap absent) to run with the key unverified, so they restated 41.20 and the cap-on cases no longer differed from the control only by the capability. If `reverifyForeignKeys` had silently failed, the cap cases would still have passed. `setupParChi` now always puts the key back to verified, the `fkState` parameter is gone, and the controls once again record the wrong answers the cap prevents (join eliminated, orphan leaks; EXISTS passes the orphan; NOT EXISTS folds to empty). The header comment was updated to match.
- Docs: module-capabilities.md's runtime-site sentence now says which keys are marked. Sibling ticket `constraint-trust-marks-unchecked-maintenance-writes` hint updated for the new signature.

**Filed**

- `tickets/backlog/bug-dropping-parent-with-foreign-keys-off-leaves-key-verified.md` (repro verified): with the option off, `drop table p` while children reference it, then `create table p`, leaves the child key verified over orphans, so `not exists` folds to 0. A DROP is schema, not a row write, so this ticket's rule does not reach it; the site is `SchemaManager.dropTable` / the `apply schema` drop path.

**Checked, no change**

- Probe results after the fix match the documented rule: child non-key update, plain parent insert, `do nothing` upsert, zero-row insert and child delete mark nothing; child key update marks that key; parent PK / unique update marks the keys over it; `or replace` and `do update` mark all inbound keys; prepared with the option on and run with it off marks; rolled-back unchecked write stays unverified (documented as not transactional).
- `ForeignKeyAction` has no separate `no action` value (it is parsed as `restrict`), so the restrict/propagate split of inbound keys covers every key.
- UPDATE has no statement-level OR clause in the AST, so `tableDeclaresReplaceConflict` is the only displacement source for UPDATE; an explicit INSERT OR clause overrides a declared REPLACE correctly.
- All `new DmlExecutorNode` sites (three builders plus `withChildren`) pass the new fields; the now-required constructor params make a missed site a compile error.
- Every DML execution path (insert, update, delete) goes through `runWithStatementSavepoints`, so the execution-level mark cannot be bypassed; the `ctx` it passes is the `RuntimeContext`.
- Other live reads of the option (`write-site-analysis.ts`, MV maintenance, `findChildBlockingDrop`, lens gates) are outside this ticket: maintenance is `constraint-trust-marks-unchecked-maintenance-writes`, the lens sites carry the implementer's comment on why a logical key needs no mark, the drop path is filed above.
- Implementer's listed gaps (over-mark on a built-off/run-on toggle, UPDATE under declared REPLACE marking all inbound keys, ingestion seam, persistence, bundle import over-marking) are documented at their sites or in docs and are conservative in the safe direction; left as they are. The accepted-tradeoff `NOTE:` at `markForeignKeysWrittenUnchecked` stands.
- Tripwire, no new note needed: per-row cost while the option is off is now a reverse-index lookup, a `getTable` per covered key and one closure per row. The existing `NOTE:` on `parentSideForeignKeysEnforced` covers the mid-statement path; not measured.
- Source hygiene: new and changed functions are small and single-purpose; comments explain why rather than narrating.

**Validation:** `corepack yarn lint` (packages/quereus) exit 0; `corepack yarn test` (packages/quereus) 11250 passing, 23 pending, 0 failing; `node test-runner.mjs --store --grep "41.20|41-foreign|fk"` 30 passing; `corepack yarn docs:check` OK. Other workspaces were not re-run: this pass changed only engine source, engine tests and docs, and the implement stage's full-workspace run passed.
