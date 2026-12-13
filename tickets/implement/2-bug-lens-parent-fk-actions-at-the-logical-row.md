description: When a row is deleted from a logical table that another logical table references with a rule saying the referencing rows should follow — be deleted too, or have their reference cleared — nothing happens if the referenced table is stored across several underlying tables. Make those follow-on writes happen, driven from the whole logical row.
prereq: bug-lens-parent-fk-restrict-at-the-logical-row
architecture: docs/lens-constraints.md#parent-side-actions-on-a-multi-table-parent
files:
  - docs/lens-constraints.md  # § Parent-side actions on a multi-table parent (phase 3 and the composition paragraph); § Divergent basis-vs-lens actions; § Current limitations (delete the rest of the pointer)
  - packages/quereus/src/planner/mutation/lens-parent-fk-logical-rows.ts  # from the prereq: admit the propagating actions into the work, and the hard refusal for an unsafe cascade-UPDATE assignment
  - packages/quereus/src/runtime/lens-parent-fk-logical-rows.ts  # from the prereq: the post-phase driver
  - packages/quereus/src/runtime/emit/view-mutation.ts  # `runBody` — the post-phase call after `drainBaseOps` on each of its three branches
  - packages/quereus/src/schema/lens-column-owners.ts  # NEW: the relation-qualified basis attribution moved out of the planner
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # `makeOwningRelationResolver` l.113, `joinBodyColumnOwners` l.153, `joinBodyBasisSources` l.173 move to schema/ and are imported back; `lensParentSideForeignKeyRedundant` l.1086
  - packages/quereus/src/schema/lens-fk-discovery.ts  # `mappedFkBasisPairs` l.173 (relation-qualified parent side), `buildLensBasisFkGate` l.422, `basisFksOverriddenByDivergentLensFk` l.487, `matchingBasisFksForLensRef` l.269
  - packages/quereus/src/schema/manager.ts  # `basisTableBacksLogicalParentFk` l.1738 — the gate's doc comment records the single-spine omission and must be re-stated
  - packages/quereus/src/runtime/foreign-key-actions.ts  # export `issueLensFkAction` (l.885) for reuse; `executeLensForeignKeyActions` l.720 keeps its single-spine reverse map
  - packages/quereus/src/runtime/fk-statement-batch.ts  # the `NOTE:` at l.152 about lens-routed per-row actions — extend it to this seam
  - packages/quereus/test/lens-enforcement.spec.ts  # the cascade no-op test at l.2391 becomes the cascade contract; new propagating-action cases
difficulty: hard
repro: verified
----
Decided `Nathan Allan, 2026-12-12`: a foreign key's delete and update actions are enforced even when the referenced table is stored across several basis tables, at the logical row — option B of `bug-lens-parent-fk-actions-skip-multi-table-parent`. The prerequisite builds the seam and its RESTRICT half; this ticket adds phase 3 (CASCADE / SET NULL / SET DEFAULT) and the basis-foreign-key composition rules that phase 3 needs in order to not double-act.

## The defect, reproduced at HEAD (2026-12-13, memory module)

Take the prerequisite's reproduction and change the child's key to `on delete cascade`: the delete through the multi-table parent succeeds and the referencing logical row is **not** deleted — the logical row is gone and `la.child` still holds `(10, 1)`. `on delete set null` and `on delete set default` are skipped the same way, and so is `on update cascade` when the parent's referenced key is rewritten. The cause is the one the prerequisite documents: `executeLensForeignKeyActions` (`runtime/foreign-key-actions.ts` l.720) reverse-maps a basis write row to a parent slot through `resolveSlotBasisSource`, which answers `undefined` for a multi-table parent, so the walker finds no parent to act for.

## What to build

### 1. Phase 3 — the propagating actions on the captured logical rows

The prerequisite's work descriptor already carries the discovered refs, the per-key offsets into the captured row, and (for UPDATE) the NEW image. Extend it:

- **Plan time** (`planner/mutation/lens-parent-fk-logical-rows.ts`): admit a ref whose op-action is `cascade` / `setNull` / `setDefault` in addition to `restrict`, and record which phase each key belongs to. Call `raiseUnenforceableLogicalParentFk(unenforceable, op, isPropagatingAction)` as well as the prereq's RESTRICT filter, so a propagating key whose columns do not line up fails the statement rather than leaving orphans behind a CASCADE.
- **Runtime** (`runtime/lens-parent-fk-logical-rows.ts`): a post-phase driver over the same captured rows, mirroring the pre-phase — per key, matches built once with `lensFkColumnMatches`; per row, MATCH SIMPLE and (UPDATE) the key-move skip; then `issueLensFkAction(db, ref, matches, action, operation, oldValues, newValues)`, exported from `runtime/foreign-key-actions.ts` l.885 and reused verbatim. It already issues the DML against the logical child **view**, so the child's own rules and any nested logical cascade fire, and it already takes `SET DEFAULT` from the **logical** child column's default.
- **Emitter** (`runtime/emit/view-mutation.ts`): call the post-phase after `drainBaseOps` on each of `runBody`'s three branches, reading the rows the prereq's pre-phase already materialized. On the `'pre'`-timing RETURNING branch the rows were captured before the base ops, as everywhere else; the actions still run after them. The prerequisite's always-open fan-out savepoint is what makes a failing cascade undo the whole statement.
- The actions run **once per captured logical row**, after every basis write of the fan-out — not after each basis row write, which is what the single-source walker does. For a multi-table parent the logical row does not cease to exist until the last member write lands, so an action fired earlier would probe a half-written parent.

### 2. Cascade UPDATE needs an exact NEW value — refuse when it cannot have one

The prerequisite tolerates a missing NEW image on a RESTRICT key by enforcing unconditionally. A cascade UPDATE cannot: it writes the captured NEW value into the child, so a value that disagrees with what the member write stored would point the child at a parent key that does not exist. Where a key with `on update cascade` has a referenced column assigned by an expression that is not safely re-evaluable (non-deterministic, or subquery-bearing — the same test the prerequisite applies), **refuse the statement at plan time** with a `lens.unrealizable-constraint`-class message naming the key, the column and the reason. Loud is the contract: a logical foreign key that cannot be enforced is never skipped (§ Foreign key). Note at the site that the child's own commit-time existence check would also catch a divergence, as a second line of defence rather than the plan.

### 3. Basis-foreign-key composition, read per owning member relation

With phase 3 firing, a basis foreign key declared on the logical child's basis table and referencing one of the parent's **member** relations can now act alongside the logical action. The single-source spine already resolves this (elide on an agreeing basis action, suppress a divergent one — § Divergent basis-vs-lens actions); for a multi-table parent the same rules must be read against the member relation that owns the referenced key. Without this, a logical `set null` over a basis `cascade` deletes the child instead of nulling it, and a logical `set default` over a basis `set default` with a different default silently fails to apply (the basis write moves the child's key out from under the logical update's `where`).

Land this **with** phase 3, never before it: suppressing a basis action while the logical action still does not fire would drop enforcement outright.

- **New `packages/quereus/src/schema/lens-column-owners.ts`.** Move `makeOwningRelationResolver` (`planner/mutation/lens-enforcement.ts` l.113), `joinBodyColumnOwners` (l.153) and `joinBodyBasisSources` (l.173) there and export them; `lens-enforcement.ts` imports them back. They read only `LensSlot` / `TableSchema` and resolve names, which is exactly what `schema/lens-fk-discovery.ts`'s own header says belongs in `schema/`, and `schema/` must not import the planner. Add `resolveSlotBasisRelations(slot, schemaManager)`: every basis relation the slot's body reads — the single table when `resolveSlotBasisSource` answers, else the decomposition members' relations when the body is the synthesized member join, else the join body's FROM tables.
- **`mappedFkBasisPairs`** (`schema/lens-fk-discovery.ts` l.173): resolve the parent side through the relation-qualified attribution rather than `logicalToBasisColumnMap(parentSlot)`, and return `undefined` when any referenced column's owning relation is not `basisParent`. A bare column map is wrong for a multi-table parent — it reads compiled-body column names, and every `logical-tuple` decomposition member carries the key column under the same spelling, so a sibling member's column would match. With this change `matchingBasisFksForLensRef` (l.269) and `basisChildCarriesEquivalentFk` answer correctly for a multi-table parent whose whole referenced key lives on one member relation, and answer "no match" when the key is spread across members — where no basis foreign key can be structurally equivalent anyway, because a basis foreign key references one table. A basis foreign key over a subset of the key governs a different relationship and correctly keeps acting.
- **`buildLensBasisFkGate`** (l.422) and **`basisFksOverriddenByDivergentLensFk`** (l.487): key on every relation `resolveSlotBasisRelations` returns, not just the single spine. Re-state the gate's doc comment and `SchemaManager.basisTableBacksLogicalParentFk`'s (`schema/manager.ts` l.1738): both currently record the single-spine omission as deliberate and consistent, which stops being true. The gate may only over-report (a stray key costs a scan that finds nothing), so widening it is safe by construction.
- **Elision in the new seam:** at plan time, drop a propagating key when `matchingBasisFksForLensRef` returns a non-empty list whose every match's op-action **agrees** with the logical action — the same condition `executeLensFkActionsForParentSlot` (l.830-ish) applies per row, and the exact complement of the suppression above. Keep the complement invariant's wording in a comment at the new site rather than restating the argument.

## Edge cases & interactions

| Case | Expected | How it is verified |
| --- | --- | --- |
| Join parent, `on delete cascade` | the referencing logical row is deleted | **test** (the reproduction) |
| Join parent, `on delete set null` / `on delete set default` | the child's key is nulled / set to the **logical** child column's default | **test** (one case each) |
| Decomposition parent (no whole-row relation), `on delete cascade` | same as the join case | **test** |
| `on update cascade` with the referenced key re-keyed | the child follows to the new key | **test** |
| `on update cascade` whose assignment is non-deterministic or subquery-bearing | plan-time refusal naming the key and column | **test** (one assertion) |
| Logical `set null` over an **agreeing** basis `set null` on the owning member relation | the action applies once (the logical one elides) | by inspection of the complement invariant plus the divergent test below |
| Logical `set null` over a **divergent** basis `cascade` on the owning member relation | the child is nulled, not deleted — the basis key is suppressed and the logical action wins | **test** |
| Referenced key spread across member relations with a basis foreign key over one of its columns | no structural equivalence, so no elision and no suppression: the logical action fires and the basis key keeps governing its own relationship | by inspection (`mappedFkBasisPairs` returns `undefined` on an arity mismatch) |
| Cascade that fails (the child's own rule rejects) | the whole statement undoes, including the parent's member writes | **test** inside `begin` |
| Nested logical cascade (the child is itself a multi-table parent) | fires, because the action is issued against the child **view**, which re-enters this seam with a fresh capture | by inspection; recursion terminates by data exhaustion as on the single-source path |
| A cycle in the logical foreign-key graph | terminates by data exhaustion, as `issueLensFkAction`'s callers already do | by inspection |
| `pragma foreign_keys = false` | no work at plan time; toggled off after planning, the post-phase early-returns | by inspection (shared with the prerequisite's guard) |
| Statement-level batching | not done: the seam issues one child statement per logical row per key, as the single-source walker does per basis row. The captured set makes batching natural later | extend the existing `NOTE:` at `runtime/fk-statement-batch.ts` l.152 to name this seam; **do not file a ticket** |
| Trust-the-origin apply path (`_isFkRestrictSuppressed`) | gates RESTRICT only; the propagating actions still run, matching `assertLensRestrictsForParentMutation`'s note that cascade propagation is deliberately not gated there | by inspection |

## Tests

New cases in `packages/quereus/test/lens-enforcement.spec.ts`, beside the existing cascade block, for the rows marked **test** above. Rewrite the existing no-op test at l.2391 (*"multi-source parent — a delete/update of a multi-source logical parent fires no lens cascade and does not throw"*) in place: it becomes the cascade contract — the child of the deleted parent is gone, the child of the surviving parent untouched.

Do not add an entry to `docs/invariants.md`: it measures exactly 12,000 words, the published cap, so a new block fails `yarn docs:check`.

## Interaction with other open work

`feat-lens-reads-members-while-writing-the-whole-row-relation` (backlog) rewrites the same reverse-map loops and introduces `allLensWriteSlots`; it is not a prerequisite either way. If it lands first, iterate write slots where this ticket iterates `getAllLensSlots`, and have `resolveSlotBasisRelations` read the write slot's body.

## TODO

- [ ] New `schema/lens-column-owners.ts`: move the three attribution functions out of `lens-enforcement.ts`, add `resolveSlotBasisRelations`; `lens-enforcement.ts` imports them back (no behaviour change in this step).
- [ ] `mappedFkBasisPairs`: resolve the parent side per owning relation; return `undefined` when a referenced column is not owned by `basisParent`.
- [ ] `buildLensBasisFkGate` and `basisFksOverriddenByDivergentLensFk`: key on every basis relation of the parent slot; re-state their doc comments and `SchemaManager.basisTableBacksLogicalParentFk`'s.
- [ ] Export `issueLensFkAction` from `runtime/foreign-key-actions.ts`.
- [ ] Plan time: admit the propagating actions into the work, run the propagating `raiseUnenforceableLogicalParentFk` filter, apply the agreeing-basis elision, refuse an unsafe cascade-UPDATE assignment.
- [ ] Runtime: the post-phase driver.
- [ ] Emitter: call the post-phase after `drainBaseOps` on all three `runBody` branches.
- [ ] `docs/lens-constraints.md`: delete the remaining § Current limitations pointer; make sure § Divergent basis-vs-lens actions says the suppression is read per owning member relation.
- [ ] Extend the `NOTE:` at `runtime/fk-statement-batch.ts` l.152.
- [ ] Tests as listed; rewrite the no-op test at l.2391.
- [ ] `yarn lint && yarn build && yarn test` from the repo root (uppercase drive letter), plus `node scripts/check-docs.mjs`.
