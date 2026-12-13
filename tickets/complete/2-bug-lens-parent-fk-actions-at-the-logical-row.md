description: A row deleted from a logical table that another logical table references with a follow-on rule — delete the referencing rows too, or clear their reference — now triggers that follow-on write even when the referenced table is stored across several underlying tables. Previously nothing happened and the referencing rows were left pointing at something gone.
architecture: docs/lens-constraints.md#parent-side-actions-on-a-multi-table-parent
files: packages/quereus/src/schema/lens-column-owners.ts, packages/quereus/src/schema/lens-fk-discovery.ts, packages/quereus/src/schema/manager.ts, packages/quereus/src/planner/mutation/lens-parent-fk-logical-rows.ts, packages/quereus/src/planner/mutation/lens-enforcement.ts, packages/quereus/src/planner/mutation/mutation-diagnostic.ts, packages/quereus/src/runtime/lens-parent-fk-logical-rows.ts, packages/quereus/src/runtime/emit/view-mutation.ts, packages/quereus/src/runtime/foreign-key-actions.ts, packages/quereus/src/runtime/fk-statement-batch.ts, docs/lens-constraints.md, packages/quereus/test/lens-enforcement.spec.ts
----

# Parent-side FK actions fire at the logical row on a multi-table parent

Decided `Nathan Allan, 2026-12-12`: a foreign key's delete and update actions are enforced even when the referenced table is stored across several basis tables, at the logical row — option B of `bug-lens-parent-fk-actions-skip-multi-table-parent`.

## What was wrong

A logical foreign key whose parent is a **multi-table parent** — a lens-backed logical table whose body reads more than one basis table (a hand-written join body, or a decomposition naming no whole-row relation) — fired no parent-side action at all. The cascade walker reverse-maps a *basis write row* to a parent slot, and no single basis row of such a parent carries its whole referenced key, so a `delete from <logical parent>` removed the logical row and left every referencing logical row pointing at something gone.

## What was built

Phase 3 of docs/lens-constraints.md § Parent-side actions on a multi-table parent, on top of the capture and RESTRICT probe phases that already existed:

- `runtime/lens-parent-fk-logical-rows.ts` gained `propagateLensParentFkActionsAtLogicalRows`, driven once per captured logical row after every basis write of the fan-out, issuing the DML through the `issueLensFkAction` the single-source walker already uses (now exported) — so the child *view* is the target and its own rules and nested logical cascades fire. The MATCH SIMPLE / key-did-not-move skip rules the two phases share were factored into `referencedOldValues`.
- `runtime/emit/view-mutation.ts` calls the new post-phase after `drainBaseOps` on each `runBody` branch that can carry the seam. Both phases run inside the fan-out savepoint the mutation already opens for this seam, so a failing action undoes the member writes too.
- `schema/lens-column-owners.ts` is new: the three basis-attribution functions moved verbatim out of `planner/mutation/lens-enforcement.ts` (which imports them back), plus `resolveSlotBasisRelations` / `basisRelationKey` / `basisRelationIs`. The move is what lets `schema/lens-fk-discovery.ts` read the attribution without importing the planner.
- Basis-FK composition is read per **owning member relation**: `mappedFkBasisPairs` admits a referenced column only from the relation that owns it (so a sibling member's identically-spelled column is not the key's column), and `buildLensBasisFkGate` / `basisFksOverriddenByDivergentLensFk` key on every basis relation a parent slot reads rather than a single spine, so a divergent basis action on a member relation is suppressed and the logical action wins.
- An UPDATE whose propagating action cannot be aimed — an assigned referenced value that is non-deterministic or subquery-bearing, so the capture cannot know what the member write will store — is refused at plan time (`lens-parent-fk-unrealizable-action`), naming the key and the column.
- `LensFkAction` / `isPropagatingFkAction` moved to `schema/lens-fk-discovery.ts` beside `isRestrictFkAction`, since the planner needs the same type and predicate.
- docs/lens-constraints.md § Parent-side actions on a multi-table parent documents phase 3 and the refusal; its § Current limitations entry for the unrealized phase is gone. No `docs/invariants.md` entry: that file sits at exactly its 12,000-word cap.

## Tests

`packages/quereus/test/lens-enforcement.spec.ts`, block *parent-side FK propagating actions on a multi-table parent*: `on delete cascade` through a join-bodied parent (the reproduction), `on delete set null`, `on delete set default` taking the **logical** child column's default, a decomposition parent naming no whole-row relation with a key spread one column per member, `on update cascade` re-keying the referenced key, the plan-time refusal of a subquery-bearing assignment, a divergent basis action on the owning member relation being suppressed, a cascade the child's own CHECK rejects undoing the whole statement inside `begin … commit`, and the two cases the review added below. The former no-op test (*multi-source parent — … fires no lens cascade*) was rewritten in place as the cascade contract.

## Review findings

Read the `ticket(implement): bug-lens-parent-fk-actions-at-the-logical-row` diff first, with the handoff set aside, then the files it should have touched and the call sites around them.

### Major — found and fixed inline

- **The agreeing-basis elision was unsound, and left the ticket's own defect reachable.** `basisActionAgrees` dropped a logical propagating key whenever an equivalent basis FK on the key-owning member relation declared the same action, on the premise that the physical walker fires over that basis write. On a multi-table parent that basis write need not happen. With `main.PB references main.PA`, `chooseDeleteSides` routes a join delete to the FK-child side (`main.PB`) alone: the logical row dissolves without `main.PA` — the relation owning the referenced key — ever being written, so the basis cascade the elision deferred to never fired either, and the referencing logical row was left orphaned. `repro: verified` — the logical row disappeared from `lb.parent` while `la.child` kept `(100, 1)`.

  Fixed by removing the elision rather than narrowing it. Both actions are now allowed to run, which costs nothing observable: the logical action's `where` names the OLD key, so wherever an agreeing basis action did fire it has already cleared or moved that key and the logical statement matches no row. Confirmed by running the three agreeing shapes with the key-owning relation written — cascade delete, cascade update, and set-default whose default is a surviving key — each ending with exactly one effective application and no error. The alternative (keep the elision, gate it on the relation being written by this statement) needs the base ops' target relations threaded into `buildLensParentFkLogicalRowWork`; it buys one saved no-op statement per captured row in a narrow case and was not worth the plumbing.

  The complement invariant recorded on `basisFksOverriddenByDivergentLensFk` now says that only the **suppression** half carries to this seam, and why; docs/lens-constraints.md says the same in both sections that stated the old rule.

### Minor — found and fixed inline

- `executeLensForeignKeyActions`' doc comment still described its single-spine boundary as "consistent with the gate's omission". The gate no longer omits a multi-table parent's member relations, so that is now an over-report, not an omission; re-stated.

### Tests

- **Cut none.** Each of the nine implement-stage cases covers a distinct action, operation, body shape or composition rule; none restates the implementation, mocks a module the repository owns, or tests wiring a type already enforces.
- **Added two**, both for contracts the handoff itself named as unverified:
  - *an AGREEING basis action does not elide the logical one when the owning member relation is not written* — the defect above.
  - *a basis action on a SIBLING member relation that spells the key column the same is not suppressed* — the negative direction of the owning-relation gate in `mappedFkBasisPairs`, which only the positive direction was exercising. A false positive there suppresses a basis FK that governs a different relationship and drops the enforcement it owns; the assertion discriminates, since a gate matching by bare column name would null the child instead of letting the basis cascade delete it.

### Tripwires (recorded at the site, not filed)

- `buildLensBasisFkGate` lost its cheap single-spine early exit, so every lens slot now pays `findLogicalParentFkRefs` (itself a scan over every schema's slots) rather than only the single-source ones. It runs once per gate invalidation — lens deploy, basis-table catalog change, schema attach/detach — never per write, and the asymptotic class is what single-source slots already paid. `NOTE:` at the site says to index the refs once per build if a deploy ever feels it.

### Checked, nothing to report

- **The new parent-side relation gate does not regress the single-source paths.** `makeOwningRelationResolver` consults `slot.decomposition.members` before the single spine while `resolveSlotBasisRelations` consults the spine first, which would disagree for a decomposition addressed through its whole-row relation — but `LensSlot.decomposition` is documented (and is) undefined for exactly that body, and a single-member decomposition resolves to the same relation either way. Every caller that passes `basisParent` into `mappedFkBasisPairs` on a single-source path derives it from `resolveSlotBasisSource(parentSlot)`, so the gate is satisfied there by construction.
- **The one `runBody` branch with no post-phase call is unreachable for this seam.** It is the insert envelope, and `MutationEnvelope` is documented (and built) as mutually exclusive with the DELETE/UPDATE-only parent-FK work.
- **`phaseActionFor`'s `undefined` arm is dead today** — `ForeignKeyAction` is exactly the four-value union and `ForeignKeyConstraintSchema.onDelete` / `onUpdate` are required, so restrict ∪ propagating is total. Kept as the guard against a fifth action being swallowed into the RESTRICT phase. Same for `newKeyImage`'s `INTERNAL` throw, which a propagating UPDATE key cannot reach because the plan-time refusal runs first.
- **The plan-time refusal is wider than the ticket scoped it** (every propagating action on such an UPDATE, not just `on update cascade`) — endorsed, not narrowed. With no NEW image `keyMoved` answers "moved" for every captured row, so SET NULL / SET DEFAULT would clear a child whose parent never moved. Over-rejecting is what the document's bias permits; over-acting is a wrong write.
- **`raiseUnenforceableLogicalParentFk` is called twice** with complementary predicates. Collapsible to one call today, but the pair states which phase owns which class and survives a fifth action. Left as written.
- **The basis → parent-slot reverse-map scan is written out three times** (cascade walker, RESTRICT pre-check, divergent suppression) and is unmemoized. Pre-existing and untouched here; this change only widens what the third considers.
- **File sizes**: `wc -l` over every touched source file — the largest, `planner/mutation/lens-enforcement.ts` at 1476 lines, *shrank* by 112 through the move to `schema/lens-column-owners.ts`; nothing crossed a threshold it was not already past.
- **Resource cleanup and type safety**: no findings. The seam allocates nothing beyond the captured row array and rides the unchanged context-descriptor teardown; the diff adds no `any` and no cast beyond the `AST.ColumnExpr` narrowings the moved code already carried.
- **Nothing filed as a ticket.** The one major finding resolved inline, so nothing was left to weigh against the filing bar.

## Validation

Run from `C:\Projects\quereus`.

- `yarn workspace @quereus/quereus run lint` — clean (eslint + the test-file `tsc` pass).
- `yarn build` — clean.
- `yarn workspace @quereus/quereus run test` — **11428 passing, 0 failing**, 23 pending.
- `yarn test:scripts` — 13 pass, 0 fail.
- `yarn workspaces foreach -A --exclude quereus-workspace --exclude @quereus/quereus run test` — every workspace green (`Done in 8m 60s`).
- `node scripts/check-docs.mjs` — OK.

The root `yarn test` exceeds the 10-minute foreground cap as one command, so it was run in the three parts above, which together are what it fans out to. No pre-existing failures surfaced, so no `tickets/.pre-existing-error.md` was written.
