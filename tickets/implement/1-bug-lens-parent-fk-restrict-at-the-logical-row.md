description: When one logical table references another with a rule that forbids deleting a row while references to it remain, the engine lets the delete through if the referenced table is stored across several underlying tables, leaving the referencing row pointing at nothing. Enforce that rule by reading the whole logical row before the write instead of relying on one underlying row.
architecture: docs/lens-constraints.md#parent-side-actions-on-a-multi-table-parent
files:
  - docs/lens-constraints.md  # § Parent-side actions on a multi-table parent (the rule this ticket realizes, phases 1-2); § Which member op a constraint rides; § Current limitations (first bullet — delete the half this ticket lands)
  - packages/quereus/src/planner/mutation/lens-parent-fk-logical-rows.ts  # NEW: plan-time discovery + capture-source builder + the work descriptor
  - packages/quereus/src/runtime/lens-parent-fk-logical-rows.ts  # NEW: the runtime pre-phase driver (RESTRICT over captured logical rows)
  - packages/quereus/src/planner/nodes/view-mutation-node.ts  # new `parentFkWork` field beside `identityCapture` (ctor l.166-233); getChildren l.284; withChildren l.317
  - packages/quereus/src/runtime/emit/view-mutation.ts  # param threading (l.183-210), `run` l.317 (always open the fan-out savepoint when the work is present), `runCaptures` l.323, `runBody` l.367; `runInFanOutSavepoint` l.61
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # buildViewMutation l.68; the extraConstraints site l.329-341; the base-op map l.382-385; `lensParentSideForeignKeyConstraints` l.585; `isLensWrite` l.362
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # `collectLensParentSideForeignKeyConstraints` l.1302 — its single-spine early return STAYS (no double enforcement)
  - packages/quereus/src/runtime/foreign-key-actions.ts  # export `lensFkColumnMatches` (l.39) and `assertNoLensChildReferences` (l.1052) for reuse; `assertLensRestrictsForParentMutation` l.972 and `executeLensForeignKeyActions` l.720 keep their single-spine reverse maps
  - packages/quereus/src/runtime/fk-column-match.ts  # `referencedKeyValueChanged` l.138 (the per-value key-move test), `fkColumnMatch` l.64
  - packages/quereus/src/schema/lens-fk-discovery.ts  # `findLogicalParentFkRefs` l.356, `raiseUnenforceableLogicalParentFk` l.389
  - packages/quereus/src/schema/lens-prover.ts  # `resolveSlotBasisSource` l.541 — `undefined` IS the multi-table-parent predicate; do not add a second one
  - packages/quereus/src/planner/analysis/check-extraction.ts  # `deterministicCallProbe` l.49, `containsNonDeterministicCall` l.735 — the NEW-image re-evaluability gate
  - packages/quereus/src/planner/building/select.ts  # `buildSelectStmt` l.59 — the capture source is an ordinary planned select over the logical view
  - packages/quereus/test/lens-enforcement.spec.ts  # the no-op test at l.1870 becomes the RESTRICT contract; new parent-side multi-table cases
difficulty: hard
repro: verified
----
Decided `Nathan Allan, 2026-12-12`: a foreign key's delete and update actions are enforced even when the referenced table is stored across several basis tables, at the logical row — option B of `bug-lens-parent-fk-actions-skip-multi-table-parent`. `docs/lens-constraints.md` § *Parent-side actions on a multi-table parent* now carries the rule; this ticket realizes its phases 1 and 2 (capture + RESTRICT / NO ACTION), and `bug-lens-parent-fk-actions-at-the-logical-row` realizes phase 3 (the propagating actions).

## Terms

- **Lens / logical table** — a table declared in a `declare logical schema`, stored through a lens body (a select over basis tables).
- **Parent / child** — the logical table a logical foreign key references, and the one declaring it.
- **Multi-table parent** — a parent whose lens body reads more than one basis table: a hand-written join body, or a decomposition (a storage module advertising each logical row across several member tables) that names no whole-row relation. The predicate in code is exactly `resolveSlotBasisSource(slot, schemaManager) === undefined`.
- **Parent-side actions** — what a delete or update of a parent row does to referencing child rows: RESTRICT / NO ACTION (refuse), CASCADE, SET NULL, SET DEFAULT.

## The defect, reproduced at HEAD (2026-12-13, memory module)

```sql
pragma foreign_keys = true;
create table PA (px integer primary key);
create table PB (px integer primary key, py integer);
create table C (id integer primary key, pid integer null);
declare logical schema lb { table parent (px integer primary key, py integer null) }
  declare lens for lb over main { view parent as select a.px, b.py from main.PA a join main.PB b on a.px = b.px };
apply schema lb;
declare logical schema la { table child (id integer primary key, pid integer null,
  constraint fk_pid foreign key (pid) references lb.parent on delete restrict) }
  declare lens for la over main { view child as select id, pid from main.C };
apply schema la;
insert into main.PA values (1), (2); insert into main.PB values (1, 1), (2, 2);
insert into la.child values (10, 1);
delete from lb.parent where px = 1;
```

Observed: the delete succeeds with no error, `lb.parent` keeps only `px = 2`, and `la.child` still holds `(10, 1)` — a reference to a logical row that no longer exists. Expected: `FOREIGN KEY constraint failed: DELETE on 'parent' violates RESTRICT from 'child'`.

The same holds for a decomposition parent: logical `lb.parent` over a memory-module subclass advertising anchor `main.P_core (px)` plus optional member `main.P_y (py)`, `logical-tuple` shared key `px`, following the `AdvertisingModule` / `split()` pattern in `test/lens-row-local-null-write.spec.ts`. The child-side check works there (`insert into la.child values (12, 777)` is refused, `CHECK constraint failed: lens:fk:fk_pid`); only the parent side is skipped.

## Why it is skipped today

Every parent-side site asks `resolveSlotBasisSource` (`schema/lens-prover.ts` l.541) for "the one basis table this parent's write row belongs to", which answers only for a body with exactly one `from` item. For a multi-table parent it answers `undefined` and each site returns early:

- `collectLensParentSideForeignKeyConstraints` (`planner/mutation/lens-enforcement.ts` l.1302) returns `[]`, so no deferred `NOT EXISTS` rides the write;
- `buildLensBasisFkGate` (`schema/lens-fk-discovery.ts` l.422) records no key for the parent, so the O(1) gate short-circuits the two runtime sites;
- `assertLensRestrictsForParentMutation` (l.972) and `executeLensForeignKeyActions` (l.720) would skip the slot in their reverse-map scans anyway (`if (!basis) continue;`).

The base ops of the fan-out ARE marked `lensRouted` (`buildViewMutation` threads `isLensWrite` into every `buildBaseOp`), so the runtime hooks run per member write — they just find no parent to act for.

## What to build

A **statement-level seam on the view mutation**, carrying the parent-side work for a multi-table parent only. The single-source spine is untouched: it keeps its deferred `NOT EXISTS`, its runtime pre-check and its cascade walker, and the new seam never fires for it, so nothing is enforced twice.

### 1. Plan-time: the work descriptor and the capture (`planner/mutation/lens-parent-fk-logical-rows.ts`, new)

Build the work from `buildViewMutation` once `baseOps` exist (so every existing refusal — the anchor-scope gate, the member fan-out conflict gate — still fires first), for `req.op` of `delete` / `update` only, when all of:

- a lens slot exists for `(view.schemaName, view.name)` — the same `isLensWrite` predicate at l.362;
- `resolveSlotBasisSource(slot, ctx.schemaManager) === undefined`;
- `ctx.db.options.getBooleanOption('foreign_keys')` — the same plan-time pragma gate `lensParentSideForeignKeyConstraints` (l.585) uses;
- `findLogicalParentFkRefs(slot, sm)` yields at least one `restrict` ref for the op, after `raiseUnenforceableLogicalParentFk(unenforceable, op, a => a === 'restrict')` has had its chance to raise. **Call the raise unconditionally** whenever a multi-table parent is written, before the "any refs?" test — a key whose columns do not line up must fail the statement, never be skipped (§ Foreign key, *A logical FK that cannot be checked is never skipped*).

The descriptor holds, per enforced key: the `LogicalParentFkRef` (it already carries `childSlot`, `fk`, `childLogicalColumns`, `parentLogicalColumns`), the parent `LensSlot`, the capture-row offsets of its OLD tuple and — UPDATE only — of its NEW tuple when one was projected. Keep `FkColumnMatch` out of the descriptor: the runtime builds them once per key per execution with the existing `lensFkColumnMatches(ref, parentSlot)`, so the plan node needs no `runtime/` import.

The capture source is an ordinary planned select over the **logical view**, built once for the whole statement:

```
select <distinct referenced logical column> … [, cast(<assigned value> as <declared type>) as …]
from <parentSchema>.<parentTable> [as <stmt.alias>]
where <req.stmt.where>
```

- Use `req.stmt` (the user statement), not a lowered one, and carry `req.stmt.alias` as the FROM alias when present plus `req.stmt.schemaPath`, so a `where` written against the user's correlation name resolves. The single-source lowering synthesizes its own alias on the *lowered* statement; do not read that one.
- Project the **distinct** referenced logical columns across all enforced keys, and index each key's tuple by offset into the one row. Logical columns, logical view: no logical-to-basis column mapping is involved, which is what makes a key spread over several members work with no extra machinery.
- Plan it with `buildSelectStmt(ctx, ast)` (`planner/building/select.ts` l.59) — the same idiom the deferred row-local re-read uses for the logical view, and the same `ctx` the base ops were built under.
- **UPDATE only**, and only for a key at least one of whose referenced columns appears in `req.stmt.assignments`: additionally project each referenced column's NEW image — the assignment's value expression (already in logical terms over the logical view) wrapped in `cast(… as <the parent logical column's declared type name>)`, so OLD and NEW are compared in the same domain and `set px = '1'` over an integer key does not read as a key move. An unassigned referenced column's NEW offset is its OLD offset.
- **UPDATE, no referenced column assigned by the statement:** that key cannot move, so emit no work for it — a plan-time short-circuit, strictly cheaper than the runtime value comparison and the common case.
- **UPDATE, assigned value not safely re-evaluable** — `containsNonDeterministicCall(expr, deterministicCallProbe(ctx.schemaManager))` (`planner/analysis/check-extraction.ts` l.735 / l.49), or the expression contains a subquery (`subquery` / `select` / `exists` node, as `collectValueScopes` in `planner/mutation/decomposition.ts` l.1113 tests): project **no** NEW image for that key and mark it "always enforce". Re-evaluating such an expression in the capture could disagree with what the member write stores, and over-rejecting a benign rewrite is the documented "any uncertainty enforces" bias. Put a `NOTE:` at the site saying so.

### 2. The plan node (`planner/nodes/view-mutation-node.ts`)

Add `parentFkWork?: LensParentFkWork` as the last constructor parameter, documented the way `IdentityCapture` is: mutually exclusive with `envelope` (that one is INSERT-only, this one DELETE/UPDATE-only). Thread `parentFkWork.source` through `getChildren` (l.284) **last**, after the envelope children, and slice it back last in `withChildren` (l.317) so no existing cursor arithmetic moves. Leave it out of `getRelations` for the same reason the capture sources are out: it is a side input the emitter materializes, never a forwarded relation.

### 3. The emitter (`runtime/emit/view-mutation.ts`)

- One more param slot for the capture source, appended last (matching `getChildren`).
- `run` (l.317) opens the fan-out savepoint when `baseOpCount > 1` **or** `parentFkWork` is present. A multi-table parent can lower to a single base op (a join delete that `chooseDeleteSides` routes to the FK-child side alone — the reproduction above is exactly that), and the pre-phase runs outside that op's own `__stmt_atomic_N` savepoint, so without this a rejection could leave the statement's other effects behind. Extend `runInFanOutSavepoint`'s doc comment (l.61) to say why the one-base-op exemption does not apply here; the `insert or fail` reason it records is INSERT-only and this seam never rides an insert.
- Inside `runBody`, **before** every branch (so it precedes the `'pre'` RETURNING capture as well as the base ops): materialize the capture rows with the existing `collectRows`, then call the runtime pre-phase. Do not stash them in `rctx.tableContexts` — no base op reads them, so keep them local and leave the descriptor machinery alone. Hold the rows in a local the follow-up ticket can read, so phase 3 adds a post-phase call and nothing else here.
- Materialize nothing and call nothing when `parentFkWork` is absent; call nothing when the row set is empty.

### 4. The runtime pre-phase (`runtime/lens-parent-fk-logical-rows.ts`, new)

Export one function taking `(db, work, rows)`. For each enforced key, in order:

- early-return the whole phase when `db._isFkRestrictSuppressed()` (the trust-the-origin apply path, as `assertLensRestrictsForParentMutation` l.973 does) or when `foreign_keys` has been switched off since planning. Mark nothing on the way out — a logical FK is never read by the optimizer, the same reasoning the two existing lens runtime sites record.
- build the key's matches once with `lensFkColumnMatches(ref, parentSlot)` (export it from `runtime/foreign-key-actions.ts` l.39).
- per captured row: read the OLD tuple by offset; skip the row when any value is NULL (MATCH SIMPLE); for UPDATE skip it when the key did not move — `referencedKeyValueChanged` (`runtime/fk-column-match.ts` l.138) per column against the NEW tuple, under the match's `keyEquality`; when the key has no NEW image ("always enforce"), do not skip.
- probe the logical child with the existing `assertNoLensChildReferences` (export it from `foreign-key-actions.ts` l.1052), which already issues `select 1 from <qualified logical child> where <fkMatchWhere> limit 1` through the internal statement cache and raises the `violates RESTRICT` message. Reuse it verbatim — do not restate the probe or the message.

Keep both new files under ~250 lines; `lens-enforcement.ts` (1,571 lines) and `foreign-key-actions.ts` (1,079) are already past this project's ~1,000-line seam (`debt-oversized-source-files`), so new code goes in new files and the existing ones only gain two `export` keywords.

## Edge cases & interactions

| Case | Expected | How it is verified |
| --- | --- | --- |
| Join parent, `on delete restrict`, child referencing | statement raises `violates RESTRICT`, nothing written | **test** (the reproduction) |
| Decomposition parent (no whole-row relation), `on delete restrict` | same | **test** |
| Composite key spread one column per member | same — the capture reads logical columns, so nothing extra is needed | **test** (the decomposition case uses a two-column key across two members) |
| Join delete routed to one side only (`chooseDeleteSides` picks the FK-child side) | still enforced: the capture is pre-write and shape-independent, and the logical row leaves the view whichever preserved side is removed | by inspection + the reproduction, which is this shape |
| Single base op | the fan-out savepoint still opens, so a rejection leaves nothing | **test**: inside `begin`, a rejected delete leaves every member table intact |
| UPDATE assigning no referenced column | no capture is built at all, no probe runs | **test** (`update lb.parent set py = …` with a RESTRICT key on `px` succeeds) |
| UPDATE that re-keys a referenced row | raises | **test** |
| UPDATE that rewrites the key to the same value (`set px = px`, `set px = '1'` over integer `px`) | does not raise — the cast plus `keyEquality` short-circuit | **test** |
| UPDATE whose assignment to a referenced column is non-deterministic or subquery-bearing | no NEW image, so enforced unconditionally (may over-reject a benign rewrite) | by inspection plus a `NOTE:` at the site |
| Key with an arity mismatch (parent re-applied with a wider primary key) and a RESTRICT action | the statement raises the shared arity message, never skips | **test** (one assertion) |
| MATCH SIMPLE: a captured OLD tuple with a NULL component | that row participates in no match, skipped | by inspection (shared with the existing single-source path) |
| `pragma foreign_keys = false` | no work at plan time; toggled off after planning, the runtime phase early-returns | **test** for the plan-time gate (mirror the existing pragma-off case at l.1860); inspection for the toggle |
| Single-source parent, a decomposition addressed through its whole-row relation included | unchanged — `resolveSlotBasisSource` answers, so no work is built and nothing fires twice | pinned by the existing suite, `test/lens-whole-row-relation.spec.ts` included |
| Basis-direct write to a member table | no view mutation, so no logical enforcement (LENS-003) | by inspection |
| A multi-table logical parent reached through a *basis* cascade mid-statement | NOT covered by this seam, which is keyed on the statement's own target; the transitive pre-walk reaches a single-spine logical parent only. Consistent with LENS-003, but write it down | a § Current limitations bullet in this ticket's doc edit |
| RETURNING through the mutation | the pre-phase runs before the `'pre'` delete re-query and before the base ops; the `'post'` update re-query is unaffected | by inspection of the `runBody` ordering |
| Set-op bodied view | unreachable: a lens body cannot be a compound select, and `buildSetOpMutation` dispatches above this code | by inspection |
| INSERT through a multi-table parent | no parent-side work (an insert cannot orphan a child); the INSERT paths dispatch above this code | by inspection |

## Tests

New cases in `packages/quereus/test/lens-enforcement.spec.ts`, beside the existing parent-side block. The reproduction is the required one; the rest are the branch contracts marked **test** above. Rewrite the existing no-op test at l.1870 (*"a multi-source parent is a documented no-op …"*) in place: its two `collectLensParentSideForeignKeyConstraints` assertions stay true (the deferred `NOT EXISTS` collector is still single-spine) — keep them, with the comment updated to say the enforcement moved to the statement-level seam — and change its `delete from x.parent` / `update x.parent` expectations from "does not throw" to the RESTRICT contract. Do not touch the cascade no-op test at l.2391; that one belongs to the follow-up ticket.

Do not add an entry to `docs/invariants.md`: it measures exactly 12,000 words, the published cap, so a new block fails `yarn docs:check`. The rule lives in `docs/lens-constraints.md` § *Parent-side actions on a multi-table parent*.

## Interaction with other open work

`feat-lens-reads-members-while-writing-the-whole-row-relation` (backlog) splits a slot into read and write slots and rewrites the same reverse-map loops in `lens-fk-discovery.ts` / `foreign-key-actions.ts`. It is not a prerequisite either way; if it lands first, resolve the parent slot through `getLensWriteSlot` wherever this ticket resolves it through `getLensSlot`.

## TODO

- [ ] Export `lensFkColumnMatches` and `assertNoLensChildReferences` from `runtime/foreign-key-actions.ts`; change nothing else there.
- [ ] New `planner/mutation/lens-parent-fk-logical-rows.ts`: the `LensParentFkWork` descriptor type, the discovery plus raise, the distinct-referenced-column projection, the UPDATE NEW-image projection and its re-evaluability gate, the capture select built through `buildSelectStmt`.
- [ ] New `runtime/lens-parent-fk-logical-rows.ts`: the pre-phase driver (suppression / pragma guard, per-key matches, MATCH SIMPLE and key-move skips, the child probe).
- [ ] `ViewMutationNode`: the `parentFkWork` field, its doc comment, `getChildren` / `withChildren` threading.
- [ ] `emitViewMutation`: the extra param, the always-savepoint rule and its doc note, the pre-phase call at the top of `runBody` keeping the captured rows for phase 3.
- [ ] `buildViewMutation`: build the work after `baseOps`, pass it to `ViewMutationNode`.
- [ ] `docs/lens-constraints.md`: delete the "phases 1-2" half of the § Current limitations pointer, and add the transitive-pre-walk limitation bullet.
- [ ] Tests: the reproduction (join and decomposition, composite key), the savepoint case, the four UPDATE cases, the arity-mismatch raise, the pragma-off case; rewrite the no-op test at l.1870.
- [ ] `yarn lint && yarn build && yarn test` from the repo root (uppercase drive letter), plus `node scripts/check-docs.mjs`.
