description: A logical table now re-checks the key and NOT NULL conclusions it drew from its storage tables whenever one of those storage tables has changed, so queries and writes through it no longer rely on facts the storage stopped guaranteeing.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/schema/lens-prover.ts (`currentLensVerdict`, `basisUnchanged`, `reproveSlot`, `snapshotProofBasis`, `recordLensVerdict`, `planBody`, `computeLensAssertedKeyFds`)
  - packages/quereus/src/schema/lens.ts (`LensSlot.provedAgainst`)
  - packages/quereus/src/schema/lens-compiler.ts (deploy records via `recordLensVerdict`)
  - packages/quereus/src/planner/mutation/lens-enforcement.ts (collectors read `currentLensVerdict`)
  - packages/quereus/src/planner/building/view-mutation-builder.ts, packages/quereus/src/planner/mutation/single-source.ts
  - packages/quereus/src/schema/lens-fk-discovery.ts (`enforcedLogicalFks` keeps the stored verdict)
  - packages/quereus/test/lens-fd-contribution.spec.ts
  - docs/lens-prover.md, docs/lens-constraints.md, docs/module-capabilities.md, docs/invariants.md
----
## What shipped

The lens prover's verdict for a logical table (its constraint obligations and read-only flag) used to be computed once at `apply schema` and trusted afterwards. A basis change (dropped UNIQUE, a NOT NULL losing verification, a basis redeploy) left reads asserting key facts the basis no longer guaranteed, and writes skipping enforcement of keys the basis no longer enforced.

Now each proof records the basis tables and views its body plan resolved (plus the single basis source it reads directly), by catalog record. `currentLensVerdict(slot, db)` compares those records by identity with what the catalog holds now and re-runs `proveLens` when any has been replaced, logging (never throwing) diagnostics a deploy would refuse. Every plan-time consumer reads through it: the read-side FD gate, the lens write collectors, and the read-only gate. Logical FK obligations stay on the stored verdict, since FK classification never reads the basis; this keeps proving out of the runtime cascade walker. See docs/lens-prover.md § When the verdict is recomputed.

Implemented in `ticket(implement): lens-proved-keys-outlive-basis-verification`.

## Review findings

**Checked, by reading and running:**

- Every reader of `LensSlot.obligations` / `readOnly` in `src/` (grep). All plan-time readers go through `currentLensVerdict`. The two exceptions are `enforcedLogicalFks`, which is correct because `classifyConstraint` returns `enforced-fk` for every FK without consulting the basis, and the deploy report's `obligationsByTable`, which is deploy-scoped by design.
- Cached-plan invalidation (the thing the new tests did not cover). With a throwaway spec: a prepared `select distinct` compiled before `alter table … drop constraint` re-planned and returned the de-duplicated row; a prepared `insert` through the lens compiled before the drop was refused afterward; a prepared read re-planned after `setConstraintVerification` and the slot's obligations were replaced; repeated reads and inserts with an unchanged basis did **not** re-prove (data writes do not replace the table record). All four passed. Spec deleted.
- Re-prove cost under statistics refresh. `ANALYZE` (manual or auto) replaces the `TableSchema` and already fires `table_modified`, which drops dependent plans, so the added cost is one body plan per refresh, bounded by auto-analyze's duty-cycle cooldown. The implementer's tripwire `NOTE:` at `basisUnchanged` covers the revisit condition.
- Concurrency. `planBody` → `_getPlanWithDependencies` is synchronous, so `reproveSlot` is atomic with respect to the event loop, including on the lock-free committed-read path. The module-level `WeakSet` re-entry guard is per slot and does not leak across databases.
- Deploy flow (`lens-compiler.ts`). Nothing derives further slot state from `obligations` after proving, so a re-prove leaves nothing stale beside the deploy report. The logical views are registered after proving; bodies read only basis objects, so the snapshot is current at deploy.
- Row-time keys. Dropping only the covering MV does not re-prove, but the basis UNIQUE it answers still enforces writes and the read FD is re-validated per plan (`revalidateRowTime`). Dropping the basis UNIQUE replaces the basis record and does re-prove. Correct as handed off.
- Tests: the three new reproductions each pin a distinct arm (FD gate, read end to end, write enforcement) and were confirmed by the implementer to fail without the re-prove. Kept all three. The `lens-enforcement.spec.ts` changes are signature updates only.
- Docs: read every touched doc plus lens*.md for stale "classified at deploy only" wording.

**Found and fixed in this pass (minor):**

- `docs/lens-constraints.md` § intro still said each constraint is "classified at deploy", with no mention of re-classification. Added the clause and a link to lens-prover.md § When the verdict is recomputed.

**Tripwires recorded:**

- UDF re-registration does not re-prove (function dependencies are not snapshotted). Parked as a `NOTE:` at `snapshotProofBasis` in `lens-prover.ts`. It only matters if a function used by a lens body or authored inverse is re-registered with different behaviour.
- Basis record identity trips on stats refresh and tag edits. The implementer's existing `NOTE:` at `basisUnchanged` covers this; no change.

**Considered, no action:**

- A body that fails to plan re-proves at every consumer. Such a body also fails the outer read and write, so no repeated hot path exists. Accepted as handed off, and documented in lens-prover.md.
- `lens-prover.ts` is 2728 lines (`wc -l`). The new verdict-currency section (~110 lines) could move to its own module, but `computeLensAssertedKeyFds` (in lens-prover) calls `currentLensVerdict`, which calls `proveLens`, so the split would create a runtime import cycle. Left in place. The file was already over 2600 lines before this ticket, and no open ticket claims a split.
- The deploy report and acknowledgment state stay as of deploy. No consumer reads `slot.obligations` for introspection, so nothing reports a stale verdict.
- `docs/invariants.md` is 4 words under its cap. The split is already tracked by `invariant-register-outgrows-word-cap` (blocked/), so nothing was added there.

**Not found:** no major defects, no regressions, and no error-handling gaps (re-prove errors are logged on `quereus:schema:lens-prover:warn`, consistent with the ticket's "log, don't throw").

**Validation:** `yarn workspace @quereus/quereus lint` clean; `yarn docs:check` OK; `yarn workspace @quereus/quereus test` 11245 passing, 23 pending.
