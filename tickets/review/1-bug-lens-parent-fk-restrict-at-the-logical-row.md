description: A rule that forbids deleting a row while other rows still reference it was being ignored when the referenced table is stored across several underlying tables, leaving references pointing at nothing. It is now enforced by reading the whole logical row before the write. Review the new statement-level enforcement seam.
architecture: docs/lens-constraints.md#parent-side-actions-on-a-multi-table-parent
files:
  - packages/quereus/src/planner/mutation/lens-parent-fk-logical-rows.ts  # NEW (312 lines) — discovery, the capture projection and select, the work descriptor
  - packages/quereus/src/runtime/lens-parent-fk-logical-rows.ts  # NEW (82 lines) — the RESTRICT pre-phase over the captured rows
  - packages/quereus/src/planner/nodes/view-mutation-node.ts  # new `parentFkWork` ctor param (last), getChildren/withChildren threading (last), toString/getLogicalAttributes
  - packages/quereus/src/runtime/emit/view-mutation.ts  # param slot (last), the always-savepoint rule in `run`, `runParentFkPrePhase` + its call at the top of `runBody`
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # `buildLensParentFkLogicalRowWork` call before the ViewMutationNode construction
  - packages/quereus/src/runtime/foreign-key-actions.ts  # `lensFkColumnMatches` and `assertNoLensChildReferences` exported; doc comments only otherwise
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # doc comment only — the single-spine early return is unchanged
  - docs/lens-constraints.md  # § Current limitations — the phases 1-2 half deleted, the transitive-pre-walk bullet added
  - packages/quereus/test/lens-enforcement.spec.ts  # new describe block (8 cases) + the rewritten no-op test
difficulty: hard
----
## What landed

A **statement-level seam on the view mutation** enforces the RESTRICT / NO ACTION parent-side action of a logical foreign key whose parent is a **multi-table parent** — a lens-backed logical table whose body reads more than one basis table (a hand-written join body, or a decomposition naming no whole-row relation). Every single-source seam skipped such a parent by construction, because they all resolve "the one basis table this write row belongs to" through `resolveSlotBasisSource`, which answers `undefined`. The result was a silent orphan: `delete from lb.parent where px = 1` succeeded with a `la.child` row still pointing at the gone logical row.

The seam has two halves:

- **Plan time** (`planner/mutation/lens-parent-fk-logical-rows.ts`): discover the referencing RESTRICT keys, apply the op short-circuits, and build an ordinary planned `select <referenced logical columns> from <logical parent> where <the statement's own where>` as the capture relation. The projection is in **logical** columns over the **logical** view, which is what makes a key spread one column per member relation work with no logical→basis mapping at all.
- **Runtime** (`runtime/lens-parent-fk-logical-rows.ts`): materialize that capture before any basis write and, per captured row per key, run the existing `assertNoLensChildReferences` probe — the identical SQL and the identical `violates RESTRICT` message the single-source pre-check raises.

The two seams **partition** the parent slots on exactly `resolveSlotBasisSource(slot) === undefined`, so nothing is enforced twice. `collectLensParentSideForeignKeyConstraints`'s single-spine early return is unchanged by design; only its doc comment now says why.

Phase 3 of the specification (CASCADE / SET NULL / SET DEFAULT at the logical row) is **not** in this ticket — `bug-lens-parent-fk-actions-at-the-logical-row` owns it, and the emitter's `runParentFkPrePhase` already returns the captured rows so that ticket adds a post-phase call and nothing else there.

## How to validate by hand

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
delete from lb.parent where px = 1;   -- now: FOREIGN KEY constraint failed: DELETE on 'parent' violates RESTRICT from 'child'
delete from lb.parent where px = 2;   -- still succeeds (unreferenced)
```

`select op, detail from query_plan('delete from lb.parent where px = 1')` shows the capture as `PROJECT SELECT px AS __pfk_old_0` over `FILTER WHERE px = 1`, and the instruction note reads `viewMutation(2 base ops +parentfk(1))`.

## Tests added, and what each verifies

All in `packages/quereus/test/lens-enforcement.spec.ts`, in the new `lens enforcement: parent-side FK RESTRICT on a multi-table parent` block.

| Test | What it pins |
| --- | --- |
| the core gap — deleting a referenced row of a join-bodied parent ABORTs and writes nothing | the reproduction; and that **both** member tables and the child row are untouched by the rejected statement |
| a decomposition parent naming no whole-row relation enforces delete and key-update, including a key spread one column per member | the decomposition spine (anchor `P_core(px)` + optional `P_y(py)`): a composite key `(px, py)` spanning both members, a single-column key on the anchor, and the UPDATE arm through `decomposeDecompositionUpdate` (moving `py`, which lives on the optional member). Also carries the child-side control, which already worked |
| a rejected delete inside a transaction leaves every member table intact, even when the fan-out is ONE base op | the always-open fan-out savepoint. The basis FK `PB.px → PA.px` makes `chooseDeleteSides` route to the FK-child side alone, which is the shape otherwise exempt from the savepoint |
| an UPDATE assigning no referenced column builds no capture and succeeds | the plan-time short-circuit: a key no assignment touches cannot move, so no work is emitted at all |
| an UPDATE that re-keys a referenced row ABORTs | the OLD/NEW key-move comparison, plus its negative (re-keying an *unreferenced* row is accepted) |
| an UPDATE that rewrites the referenced key to the same value does NOT abort | the NEW-image cast + `keyEquality` short-circuit: both `set px = px` and `set px = '1'` over an integer `px` |
| a RESTRICT key whose columns no longer line up fails the statement rather than being skipped | `raiseUnenforceableLogicalParentFk` is called unconditionally, so an arity-mismatched key raises the shared wording instead of disappearing with the rest of the work |
| the foreign_keys pragma gates the seam | the plan-time pragma gate, mirroring the existing single-source pragma-off case |

**Rewritten in place:** `a multi-source parent is a documented no-op …` → `a multi-source parent is enforced at the statement-level seam, not by the deferred collector`. Its two `collectLensParentSideForeignKeyConstraints` assertions are kept verbatim (they are still true and are now load-bearing: the collector must stay single-spine so the two seams cannot both fire); its delete/update expectations changed from "does not throw" to the RESTRICT contract. The cascade no-op test (now ~l.2400) is deliberately **untouched** — it belongs to the phase-3 ticket.

No other test was added. In particular the "by inspection" rows of the ticket's table (the one-sided join delete, MATCH SIMPLE, the mid-execution pragma toggle, the set-op / INSERT unreachability, RETURNING ordering) got none; the RETURNING and non-deterministic-assignment paths were exercised by hand during implementation (both behave as specified) but are not pinned.

## Known gaps and judgement calls the reviewer should weigh

- **The new planner file is 312 lines, over the ticket's ~250 guidance** (`wc -l packages/quereus/src/planner/mutation/lens-parent-fk-logical-rows.ts`). The excess is doc comments, each explaining a non-obvious decision; the runtime file is 82. Both are far under the project's ~1,000-line seam. I chose not to cut the prose.
- **An `ephemeral` guard beyond the ticket's stated predicate.** `buildLensParentFkLogicalRowWork` returns early for `view.ephemeral` (a CTE-name / inline-subquery target) before the slot lookup. The ticket specified only "the same `isLensWrite` predicate", but an ephemeral target's `schemaName`/`name` are the *current schema* plus the *correlation name*, which can collide with a real lens slot — and unlike the sibling collectors (which would merely synthesize a constraint that fails to resolve), this seam would **capture rows from the wrong relation**. The guard removes only wrong behaviour; it is a one-line divergence worth a second opinion. Verified by hand that `with parent as (…) delete from parent where …` is unaffected.
- **The fan-out savepoint for a single base op changes no outcome today.** The RESTRICT pre-phase raises before any write, so there is nothing for the savepoint to undo in phases 1-2. It is held now because phase 3's post-write actions need it and it costs nothing (`update`/`delete` carry no `or fail` clause in this dialect, so the one-base-op exemption's INSERT-only reason does not apply). The doc comments say exactly this; the test pins the atomicity contract rather than a behaviour difference.
- **A tripwire, recorded as a `NOTE:` at the site** in `runtime/lens-parent-fk-logical-rows.ts`: the phase issues one cached child probe per captured row per key. That is the same per-row shape the single-source sites have, but there the row set arrives one basis write row at a time while here the whole affected set arrives at once. If a multi-table parent ever sees large DELETE/UPDATE row sets, collapse each key into one probe over the captured keys, as `runtime/fk-statement-batch.ts` does for the physical sites.
- **A `NOTE:` at the non-re-evaluability site** in the planner file records the deliberate over-rejection: an assigned value that is non-deterministic or subquery-bearing gets no NEW image, so the probe runs for every captured row even when the rewrite re-asserted the same key. Verified by hand (`set px = (select 1)` on a referenced row raises; on an unreferenced row it is accepted).
- **`castToDeclaredType` always casts**, where `runtime/fk-column-match.ts`'s analogue casts only when the two column types differ. The assigned value's static type is not known at plan time, so there is nothing to compare against; the cast target is the column's own registered declared-type name, which `requireRegisteredTypeName` therefore always resolves.
- **A new `docs/lens-constraints.md` § Current limitations bullet** records a boundary the seam does not cover: a multi-table logical parent reached through a *basis* cascade mid-statement. The seam is keyed on the statement's own target and the transitive RESTRICT pre-walk reaches a single-spine logical parent only. Consistent with LENS-003, but sharper than the single-source case.

## Validation run

From `C:\Projects\quereus` (uppercase drive letter):

- `yarn lint` — clean (eslint + the test-file `tsc` pass).
- `yarn build` — clean.
- `yarn test` — 11,418 passing / 23 pending in `@quereus/quereus`, every other workspace leg passing, exit 0 (`tickets/.logs/bug-lens-parent-fk-restrict.*.log`).
- `node scripts/check-docs.mjs` — `Docs OK`. No `docs/invariants.md` entry was added: the file measures exactly 12,000 words, the published cap.
