description: A logical table now re-checks the key and NOT NULL conclusions it drew from its storage tables whenever one of those storage tables has changed, so queries and writes through it no longer rely on facts the storage stopped guaranteeing. Review the lazy re-prove and the places that read the verdict.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/schema/lens-prover.ts (`currentLensVerdict`, `basisUnchanged` + its tripwire `NOTE:`, `reproveSlot`, `snapshotProofBasis`, `recordLensVerdict`, `planBody`, `computeLensAssertedKeyFds`, `revalidateRowTime` comment, `classifyNotNullConstraint` — stale `NOTE:` removed)
  - packages/quereus/src/schema/lens.ts (`LensSlot.provedAgainst`, doc on `obligations` / `readOnly`)
  - packages/quereus/src/schema/lens-compiler.ts (~:203, deploy records via `recordLensVerdict`)
  - packages/quereus/src/planner/mutation/lens-enforcement.ts (collectors read `currentLensVerdict`; `collectLensRowLocalLogicalChecks`, `collectLensSetLevelConstraints`, `hasCommitTimeSetLevelObligation` now take `db`)
  - packages/quereus/src/planner/building/view-mutation-builder.ts (call sites pass `ctx.db`)
  - packages/quereus/src/planner/mutation/single-source.ts (`analyzeView` read-only gate)
  - packages/quereus/src/schema/lens-fk-discovery.ts (`enforcedLogicalFks` keeps the stored verdict, comment says why)
  - packages/quereus/test/lens-fd-contribution.spec.ts (three new reproductions), packages/quereus/test/lens-enforcement.spec.ts (signature updates only)
  - docs/lens-prover.md (§ When the verdict is recomputed — new), docs/lens-constraints.md (§ FD contribution), docs/module-capabilities.md (guarantee 5), docs/invariants.md (LENS-005)
----
## What changed

The lens prover's verdict for a logical table (`LensSlot.obligations` and `readOnly`) used to be computed once, at `apply schema x`, and trusted forever. When a storage ("basis") table it was proved from changed — a dropped UNIQUE, a NOT NULL losing verification through `setConstraintVerification`, a redeploy of the basis schema — reads kept an unconditional key fact (DISTINCT was eliminated over duplicate rows) and writes skipped enforcing a key the basis no longer enforced.

Now:

- `proveLens` plans the body with `db._getPlanWithDependencies` and returns `provedAgainst`: every `table` dependency's registered `TableSchema` and every `view` / `view_read` dependency's `ViewSchema`, plus the single basis source the prover reads from the catalog directly (`resolveSingleBasisSource`). A body that fails to plan yields `incomplete: true`, which forces a re-prove at the next consumer.
- `recordLensVerdict(slot, prove)` stores obligations, readOnly and the snapshot on the slot. The deploy and the re-prove both use it.
- `currentLensVerdict(slot, db)` compares each snapshotted record with what `schemaManager.getSchema(s).getTable/getView(name)` returns now, by identity. If any record differs, it re-runs `proveLens`, records the result, logs any errors to `quereus:schema:lens-prover:warn` (never throws), and returns the new verdict. It does not re-run acknowledgment governance. A module-level `WeakSet` guards re-entry on the same slot; on re-entry it returns the stored verdict minus its `proved` obligations. A slot with no snapshot (hand-built, never proved) returns its stored verdict.
- Consumers that read the verdict through the accessor: `computeLensAssertedKeyFds` (the read-side FD gate), `collectLensRowLocalConstraints`, `collectLensRowLocalLogicalChecks`, `collectLensSetLevelConstraints`, `hasCommitTimeSetLevelObligation`, and the read-only gate in `single-source.ts` `analyzeView`.
- `enforcedLogicalFks`, and through it `collectLensForeignKeyConstraints`, the lens FK gate and the runtime cascade walker, keep the stored verdict. The prover classifies every logical FK `enforced-fk` without reading the basis, so a re-prove cannot change that set, and this keeps proving out of run time. The comment at `enforcedLogicalFks` says so. `collectLensForeignKeyConstraints` dropped its direct `slot.obligations` fast path in favour of an empty-`enforcedLogicalFks` check.
- Removed the stale `NOTE:` in `classifyNotNullConstraint`. A re-prove now reclassifies a `proved` NOT NULL to `enforced-row-local`.
- Tripwire `NOTE:` at `basisUnchanged`: identity trips on every record replacement (stats refresh, tag edit), and each trip costs one full `proveLens`.

### Nested planning (ticket item 5): checked, no change needed

The accessor can run `proveLens`, and therefore `db._getPlanWithDependencies` → `_buildPlan` + `optimizer.optimize`, while an outer statement is in `buildFrom` or its mutation is being planned. Each `_buildPlan` builds a fresh `PlanningContext` (`_buildProbeContext`) with its own dependency tracker, schema cache, CTE descriptors and output scopes. `src/planner/building`, `framework` and `mutation` have no module-level mutable "current build" state. The only shared mutable field touched is `Optimizer.lastDiagnostics`, a debug snapshot that the outer optimize overwrites afterwards. The inner build's dependencies are discarded, which is correct: the outer statement records its own dependency on the basis through the inlined body. Nested `getPlan` during planning already happens elsewhere (`rule-materialized-view-rewrite.ts:341`).

## Tests added (test/lens-fd-contribution.spec.ts, describe "lens verdict follows the current basis …")

- `a basis NOT NULL losing verification withdraws the key FD it proved`: arm 1 at the gate level. After `setConstraintVerification('y','u',{notNull:{email:false}})`, there is no FD determined by `[1]`, and the `[0]` FD stays.
- `a dropped basis UNIQUE stops DISTINCT elimination over the logical key`: arm 2, read, end to end. After the drop and two `(a, L)` rows, `select distinct email, label from x.u` returns one row.
- `a dropped basis UNIQUE puts the logical unique key back under lens enforcement`: arm 2, write. A duplicate-email insert through `x.u` fails with `lens:unique:_uc_email`.

All three were confirmed to fail with the re-prove disabled and to pass with it.

Validation: `yarn workspace @quereus/quereus test` passed (11245 passing, 23 pending). `yarn workspace @quereus/quereus lint` is clean. `yarn docs:check` is OK.

## For the reviewer: known gaps and judgment calls

- **Functions are not snapshotted.** Only table and view dependencies are recorded, as the ticket scoped it. A body or authored inverse that calls a UDF which is later re-registered with different flags (say, losing `DETERMINISTIC`) could change the bijection/round-trip verdict without triggering a re-prove. The `function` dependencies are already in the tracker (`name/numArgs`), so adding them is a small change if the reviewer thinks it is worth it.
- **Covering materialized views are not snapshotted.** The body never reads them. Row-time read FDs already re-validate per plan (`revalidateRowTime`). On the write side a row-time key relies on the basis UNIQUE, which is on the basis table record, so dropping the MV does not lose enforcement. Creating a covering MV later leaves a commit-time key at commit-time until the basis record changes, which is conservative.
- **The deploy report is not updated.** `LensDeployReport.obligationsByTable` and the acknowledgment state stay as of the deploy. Only the slot's verdict moves. No introspection TVF reads `slot.obligations` today.
- **The incomplete snapshot re-proves at every consumer** while the body keeps failing to plan, which can be up to about five per statement build. Such a body also fails the outer read, so this was judged acceptable. Worth a look if you disagree.
- **No test for the re-entry guard or the read-only gate turning current.** Re-entry is not reachable with today's body shapes (the guard is a safety net), and the read-only gate reads the same accessor the tested paths exercise.
- **Logging the re-prove errors** uses the `debug` logger (`…:warn`), so it is silent unless enabled. That matches the ticket's "log the errors" and the project's logging pattern. A host never sees a re-prove that a deploy would have refused.
- `docs/invariants.md` is 4 words under its 12000-word cap after the LENS-005 edit, so any further addition there needs the split tracked by `invariant-register-outgrows-word-cap`.
- Signature changes (`db` parameter) touched 15 call sites in `test/lens-enforcement.spec.ts`. `collectLensSetLevelConstraints` used to take an optional `schemaManager`; tests now always resolve the owning relation, with no behaviour difference in the suite.
