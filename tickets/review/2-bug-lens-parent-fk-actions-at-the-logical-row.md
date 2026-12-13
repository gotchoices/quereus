description: A row deleted from a logical table that another logical table references with a follow-on rule — delete the referencing rows too, or clear their reference — now triggers that follow-on write even when the referenced table is stored across several underlying tables. Previously nothing happened and the referencing rows were left pointing at something gone.
architecture: docs/lens-constraints.md#parent-side-actions-on-a-multi-table-parent
files:
  - packages/quereus/src/schema/lens-column-owners.ts  # NEW: the three attribution functions moved out of the planner, plus `resolveSlotBasisRelations` / `basisRelationIs` / `basisRelationKey`
  - packages/quereus/src/schema/lens-fk-discovery.ts  # `mappedFkBasisPairs` relation-qualified parent side; `LensFkAction` + `isPropagatingFkAction` moved here; `buildLensBasisFkGate` and `basisFksOverriddenByDivergentLensFk` keyed on every basis relation
  - packages/quereus/src/schema/manager.ts  # `basisTableBacksLogicalParentFk` + `lensFkGate` doc comments re-stated
  - packages/quereus/src/planner/mutation/lens-parent-fk-logical-rows.ts  # propagating keys admitted; `basisActionAgrees` elision; `refuseUnsafePropagatingUpdate`
  - packages/quereus/src/runtime/lens-parent-fk-logical-rows.ts  # `propagateLensParentFkActionsAtLogicalRows` (the post-phase driver) + shared `referencedOldValues`
  - packages/quereus/src/runtime/emit/view-mutation.ts  # `runParentFkPostPhase`, called after `drainBaseOps` on all three `runBody` branches
  - packages/quereus/src/runtime/foreign-key-actions.ts  # `issueLensFkAction` exported; action type/predicate re-pointed at schema/
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # the three attribution functions removed and imported back; `basisFksSubsuming` threads `schemaManager`
  - packages/quereus/src/planner/mutation/mutation-diagnostic.ts  # new `lens-parent-fk-unrealizable-action` reason
  - packages/quereus/src/runtime/fk-statement-batch.ts  # the batching `NOTE:` extended to this seam
  - docs/lens-constraints.md  # § Parent-side actions on a multi-table parent (phase 3 + the refusal); § Divergent basis-vs-lens actions (per owning member relation); § Current limitations pointer deleted
  - packages/quereus/test/lens-enforcement.spec.ts  # new describe block; the former no-op test rewritten as the cascade contract
difficulty: hard
----
Phase 3 of the multi-table-parent logical-row seam is built: a CASCADE / SET NULL / SET DEFAULT logical foreign key referencing a logical parent whose lens body reads several basis tables now fires, driven once per captured logical row after every basis write of the fan-out. The basis-foreign-key composition rules phase 3 needs are read per owning member relation, so an equivalent basis key on the member that holds the whole referenced key elides an agreeing logical action and is suppressed by a divergent one, exactly as on the single-source spine.

Decided `Nathan Allan, 2026-12-12`: a foreign key's delete and update actions are enforced even when the referenced table is stored across several basis tables, at the logical row — option B of `bug-lens-parent-fk-actions-skip-multi-table-parent`.

## Reproduced before, fixed after

At HEAD before the change, the ticket's reproduction (join-bodied `lb.parent` over `main.PA`/`main.PB`, `la.child` declaring `foreign key (pid) references lb.parent on delete cascade`) deleted the logical row and left `la.child` holding `(10, 1)`. After the change the child is gone. The same reproduction is now the first case of the new test block.

## What the reviewer should know

### The plan-time refusal is wider than the ticket specified

The ticket scoped the refusal to `on update cascade` with a non-re-evaluable assignment, arguing from the NEW value a cascade writes. The implementation refuses **every** propagating action on such an UPDATE, SET NULL and SET DEFAULT included. The reason: without a NEW image the seam cannot decide whether the key moved, and a propagating action taken on a row whose key never moved is a wrong write — it clears or re-points a child that still has its parent. A RESTRICT key tolerates the same gap by probing unconditionally, because over-rejecting is safe where over-acting is not. This is argued at `refuseUnsafePropagatingUpdate` and in `docs/lens-constraints.md`. If the reviewer disagrees, the narrower reading is a one-line change (`action === 'cascade'` instead of `action !== 'restrict'`) plus a decision about what SET NULL should then do.

The ticket also asked for a note that the child's own commit-time existence check is a second line of defence. It is recorded at the site, with the qualification that it does not fire for SET NULL / SET DEFAULT (both leave the child referencing something valid), so it cannot substitute for the plan-time refusal.

### What is pinned by a test and what is not

New cases in `packages/quereus/test/lens-enforcement.spec.ts`, in a new `parent-side FK propagating actions on a multi-table parent` block beside the existing cascade block:

| Test | What it verifies |
| --- | --- |
| `on delete cascade` through a join-bodied parent | the reproduction: the referencing logical row is deleted, another parent's child is not |
| `on delete set null` | the child's key is nulled, the row kept |
| `on delete set default` | the key takes the **logical** child column's default — the basis column declares none, so a basis-sourced default would write NULL and fail the assertion |
| decomposition parent naming no whole-row relation | cascade on a key spread one column per member, plus set-null on the anchor-only key |
| `on update cascade` re-keying the referenced key | the child follows to the new key |
| `on update cascade` with a subquery-bearing assignment | plan-time refusal naming the key and the column; nothing written |
| logical `set null` over a divergent basis `cascade` on the owning member relation | the child is nulled, not deleted — the basis key is suppressed |
| a cascade the child's own CHECK rejects, inside `begin … commit` | the whole statement undoes, member writes included |

The former no-op test (*"multi-source parent — a delete/update … fires no lens cascade and does not throw"*) is rewritten in place as the cascade contract: the deleted parent's child is cascaded, the surviving parent's child is not, and a non-key update still cascades nothing.

I verified the divergent-basis-action test actually detects the defect it claims: reverting `basisFksOverriddenByDivergentLensFk` to the single-spine reverse map makes it fail (the child is deleted by the basis cascade instead of nulled), and restoring the per-member map makes it pass.

**Not pinned by a test, and worth the reviewer's eye:**

- **The relation gate in `mappedFkBasisPairs` that distinguishes a sibling member's same-named column.** No test constructs a basis foreign key against a sibling member relation spelling the key column identically, so only the *positive* direction (the owning relation resolving and matching) is exercised, by the divergent-action test. The negative direction — a sibling member's `px` not counting as the key's `px` — rests on reading `makeOwningRelationResolver`. A reviewer who wants it pinned would need a decomposition parent whose logical child's basis table carries a foreign key against the non-owning member.
- **The agreeing-basis elision (`basisActionAgrees`).** It is the exact complement of the suppression and the ticket marks it "by inspection"; with one equivalent basis key it is indistinguishable from end state alone (the action applies once either way). What a test *could* pin is that it does not double-act — but SET NULL and CASCADE DELETE are both idempotent, so there is no observable difference to assert.

### A shape the update test deliberately avoids

`on update cascade` re-keying the **join column** of a join-bodied parent (`update lb.parent set px = 9` where the body joins `a.px = b.px`) dissolves the logical row: the member update touches `main.PA` only, so the join no longer produces a row for the new key. The child follows to `9`, then fails its own deferred child-side existence check and the whole statement aborts (`CHECK constraint failed: lens:fk:fk_pid`), leaving `main.PA`, `main.C` and the logical view untouched. I confirmed that by hand rather than as a test — the rollback mechanism is the same one the CHECK-rejects case already pins, so a second test for it would not pay for itself. The update test therefore re-keys `py`, which `main.PB` alone owns, so the logical row survives the re-key and the followed child still references a live parent at commit. The abort above is a property of the join body (it is what a key-column update through such a view always does), not of this seam, but a reviewer reading the test should know why the column was chosen.

### Cost change the reviewer may want to weigh

`buildLensBasisFkGate` now calls `findLogicalParentFkRefs` for **every** lens slot. It used to skip multi-source slots up front via the cheap `resolveSlotBasisSource` check; the refs are needed before the relations now, so that early exit is gone. This runs once per gate invalidation (lens deploy, basis-table catalog change, schema attach/detach), not per write, and the scan it replaced was already O(slots × schemas). Flagging it rather than defending it.

## Also in this change

- **`packages/quereus/src/schema/lens-column-owners.ts` is new**, holding `makeOwningRelationResolver`, `joinBodyColumnOwners` and `joinBodyBasisSources` moved verbatim out of `planner/mutation/lens-enforcement.ts` (which imports them back, no behaviour change), plus `resolveSlotBasisRelations`, `basisRelationKey` and `basisRelationIs`. The move is what lets `schema/lens-fk-discovery.ts` read the attribution without importing the planner.
- **`LensFkAction` and `isPropagatingFkAction` now live in `schema/lens-fk-discovery.ts`** beside `isRestrictFkAction`, rather than in `runtime/foreign-key-actions.ts` — the planner needs the same type and predicate, and `schema/` is below both. `runtime/foreign-key-actions.ts` imports them (the local `isPropagatingAction` was renamed to the shared `isPropagatingFkAction`).
- **`issueLensFkAction` is exported** and reused verbatim; the new seam adds no second copy of the DML.
- **No entry was added to `docs/invariants.md`** — it sits at exactly the 12,000-word cap, as the ticket notes.
- **The batching `NOTE:` in `runtime/fk-statement-batch.ts`** now names this seam too, and records that it is the easier of the two to batch later (its whole affected set is already one materialized row array). No ticket filed, per the ticket's instruction.

## Validation run

- `yarn workspace @quereus/quereus run lint` — clean (eslint + the test-file `tsc` pass).
- `yarn build` — clean.
- `yarn workspace @quereus/quereus run test` — **11426 passing, 0 failing**, 23 pending.
- `yarn test:scripts` — 13 pass, 0 fail.
- `yarn workspaces foreach -A --exclude quereus-workspace --exclude @quereus/quereus run test` — every workspace green (`Done in 8m 23s`; the two `failing`/`✗` grep hits in the log are the `failingKv` mock identifier in `quereus-sync`, not failures).
- `node scripts/check-docs.mjs` — OK.

Run from `C:\Projects\quereus`. The root `yarn test` exceeds the 10-minute foreground cap as one command, so it was run in the three parts above; together they are exactly what it fans out to. Logs in `tickets/.logs/2-bug-lens-parent-fk-actions.*.log`.

No pre-existing failures surfaced, so no `tickets/.pre-existing-error.md` was written.
