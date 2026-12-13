description: A rule that forbids deleting a row while other rows still reference it was being ignored when the referenced table is stored across several underlying tables, leaving references pointing at nothing. It is now enforced by reading the whole logical row before the write, and that enforcement has been reviewed.
architecture: docs/lens-constraints.md#parent-side-actions-on-a-multi-table-parent
files:
  - packages/quereus/src/planner/mutation/lens-parent-fk-logical-rows.ts  # NEW (308 lines) — discovery, the capture projection and select, the work descriptor
  - packages/quereus/src/runtime/lens-parent-fk-logical-rows.ts  # NEW (82 lines) — the RESTRICT pre-phase over the captured rows
  - packages/quereus/src/planner/nodes/view-mutation-node.ts  # new `parentFkWork` ctor param (last), getChildren/withChildren threading (last), toString/getLogicalAttributes
  - packages/quereus/src/runtime/emit/view-mutation.ts  # param slot (last), the always-savepoint rule in `run`, `runParentFkPrePhase` + its call at the top of `runBody`
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # `buildLensParentFkLogicalRowWork` call before the ViewMutationNode construction
  - packages/quereus/src/schema/lens-fk-discovery.ts  # review: new shared `isRestrictFkAction`, beside `raiseUnenforceableLogicalParentFk` which consumes it
  - packages/quereus/src/runtime/foreign-key-actions.ts  # `lensFkColumnMatches` and `assertNoLensChildReferences` exported; review: private restrict predicate replaced by the shared one
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # doc comment on the single-spine early return; review: inline restrict arrow replaced by the shared predicate
  - docs/lens-constraints.md  # § Current limitations — the phases 1-2 half deleted, the transitive-pre-walk bullet added
  - packages/quereus/test/lens-enforcement.spec.ts  # new describe block (8 cases) + the rewritten no-op test
  - tickets/backlog/debt-access-leaf-node-positional-constructors.md  # review: `ViewMutationNode` appended as a second instance of the class
difficulty: hard
----
## What landed

A **statement-level seam on the view mutation** enforces the RESTRICT / NO ACTION parent-side action of a logical foreign key whose parent is a **multi-table parent** — a lens-backed logical table whose body reads more than one basis table (a hand-written join body, or a decomposition naming no whole-row relation). Every single-source seam skipped such a parent by construction, because they all resolve "the one basis table this write row belongs to" through `resolveSlotBasisSource`, which answers `undefined`. The result was a silent orphan: `delete from lb.parent where px = 1` succeeded with a `la.child` row still pointing at the gone logical row.

The seam has two halves:

- **Plan time** (`planner/mutation/lens-parent-fk-logical-rows.ts`): discover the referencing RESTRICT keys, apply the op short-circuits, and build an ordinary planned `select <referenced logical columns> from <logical parent> where <the statement's own where>` as the capture relation. The projection is in **logical** columns over the **logical** view, which is what makes a key spread one column per member relation work with no logical-to-basis mapping at all.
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
delete from lb.parent where px = 1;   -- FOREIGN KEY constraint failed: DELETE on 'parent' violates RESTRICT from 'child'
delete from lb.parent where px = 2;   -- still succeeds (unreferenced)
```

`select op, detail from query_plan('delete from lb.parent where px = 1')` shows the capture as `PROJECT SELECT px AS __pfk_old_0` over `FILTER WHERE px = 1`, and the instruction note reads `viewMutation(2 base ops +parentfk(1))`.

## Review findings

The implement-stage diff (`ticket(implement): bug-lens-parent-fk-restrict-at-the-logical-row`) was read in full before its handoff summary. Everything below was verified by reading the code and running it — a throwaway probe script driving the engine directly through `register.mjs`, deleted afterwards — not by inspection alone except where it says so.

### Fixed inline (minor)

- **Three copies of the same RESTRICT predicate.** The diff introduced a third spelling of `action === 'restrict'` as the `enforces` argument to `raiseUnenforceableLogicalParentFk`: a private `isRestrictAction` in the new planner file, a private one of the same name in `runtime/foreign-key-actions.ts`, and an inline arrow at `planner/mutation/lens-enforcement.ts` l.1328. Hoisted to `isRestrictFkAction`, exported from `schema/lens-fk-discovery.ts` immediately above the function that consumes it — the module whose own header says it exists so the planner-side collectors and the runtime walker can share catalog-only reads without a layering violation. All three sites now call it; the two private copies are gone.
- **Two redundant `as SqlValue` casts** in `runtime/lens-parent-fk-logical-rows.ts`. `Row` *is* `SqlValue[]` (`common/types.ts` l.29), so `row[offset] as SqlValue` asserted nothing and would have hidden a future change to `Row`'s element type. Removed; `SqlValue` is still imported for `keyMoved`'s signature.

### Recorded as evidence on an existing ticket

- **`ViewMutationNode` now takes 8 positional constructor parameters**, the last 6 optional, and `withChildren` re-lists all 8 to re-mint the node — so a clone that forgets one compiles clean and silently resets it to `undefined`. The sole construction site reads `new ViewMutationNode(ctx.scope, children, returning, undefined, returningTiming, identityCapture, undefined, parentFkWork)`, two gap-filling `undefined`s whose meaning is positional only, and each new side input must be appended last purely to keep the emitter's cursor arithmetic stable. This is a second independent instance of the class `debt-access-leaf-node-positional-constructors` already owns (13 positional parameters on `IndexSeekNode`, eight hand-maintained argument lists), so it was appended there as an arm rather than filed fresh. That ticket's scope note still correctly excludes other plan nodes from *its* refactor; the arm asks only that whatever shape lands be adoptable here.

### Checked, sound, no action

- **The `ephemeral` guard the implementer flagged for a second opinion is right — keep it.** An ephemeral target's `schemaName` is `getCurrentSchemaName()` and its `name` is the correlation name (`planner/building/dml-target.ts` l.70, l.132), so a CTE named after a real lens slot in the current schema would make this seam capture rows from the wrong relation, where the sibling collectors would only synthesize a constraint that fails to resolve. Two things narrow it further than the implementer claimed: no SQL statement changes the current schema (`setCurrentSchema` has only internal callers, each restoring it), so the collision is reachable only through the embedder API; and an ephemeral target whose body reads a multi-table logical parent is refused upstream anyway (`cannot write through common table expression 'p': view body operator 'Join' is not updateable in phase 1` — confirmed for both the CTE-name and inline-subquery forms). So the guard loses no enforcement and removes a real wrong-rows hazard for one line.
- **The set-op and INSERT unreachability claims hold.** `buildSetOpMutation` returns from `buildViewMutation` before the new call, so a set-op-bodied parent would get no enforcement — but a lens slot cannot have a compound body: it is refused at parse time (pinned by *"rejects a compound (union all) override body at parse time"*, `test/lens-overrides.spec.ts` l.217), and a set-op nested inside a FROM-subquery is not a top-level set-op body, so it falls through to the generic path where the seam applies. INSERT is excluded by the op short-circuit, and an insert cannot orphan a child.
- **The synthesized cast always resolves a registered type name.** `castToDeclaredType` is the first planner-built `cast` to reach `building/expression.ts` l.179, whose comment says that arm is user-written only — so it now passes through `requireRegisteredTypeName` under `strict_type_names`. It is safe because the target is `LogicalType.name`, and the registry is keyed on that same name upper-cased, so `resolveDeclaredType` round-trips it unconditionally.
- **`valueSafelyReEvaluable` cannot be fooled by a nested container.** `walkAstNodes` discovers children reflectively and walks through records with no `type` of their own, so a `case when … then (select 1) end` or an `in (select …)` assignment is caught and correctly leaves the key with no NEW image.
- **Child ordering agrees across `getChildren` / `withChildren` / the emitter's params**, and the capture subtree is genuinely optimized despite being excluded from `getRelations()` — the plan for the reproduction shows `INDEX SCAN` / `INNER MERGE JOIN` / `ASSERTED KEYS` beneath `PROJECT SELECT px AS __pfk_old_0`, i.e. the optimizer descended via `getChildren` exactly as the identity-capture source does.
- **Basis-FK composition is specified but deliberately absent, and that is already owned.** `docs/lens-constraints.md` l.88 says a structurally-equivalent basis FK over the owning member relation elides an agreeing logical action and is suppressed by a divergent one; this seam consults neither. For RESTRICT it changes no outcome: an agreeing basis `restrict` makes both paths raise the same error, and a divergent basis `on delete cascade` under a logical `on delete restrict` is already beaten by the pre-write timing — verified by hand, the statement aborts with the lens message and both member tables are intact. Composition becomes load-bearing only when phase 3 can double-act, and `bug-lens-parent-fk-actions-at-the-logical-row` § 3 owns it in full (including the `mappedFkBasisPairs` relation-qualification and the gate widening). No new ticket.
- **The runtime pragma guard works.** Planned under `foreign_keys = true` (the statement raised), flipped off, the same SQL re-run against the cached plan: the delete is accepted and the orphan is left behind — the same outcome as planning with the pragma already off, which is the parity the plan-time gate is there for.
- **A logical row leaving a *filtered* lens body without its key moving is not an FK event** (`view parent as … where py > 0`, then `update … set py = -1`). Checked because the UPDATE short-circuit only looks at assigned *referenced* columns. It is not a regression of this seam: `buildParentSideUpdateGuard` on the single-source spine likewise fires only on a key move, so this is a pre-existing general property of parent-side logical FK enforcement, with no single new site to annotate.
- **A self-referencing logical FK on a multi-table parent** behaves as it does on the single-source spine (the pre-write probe sees the row's own reference). No divergence introduced here.
- Also exercised by hand and correct: a `with`-clause DELETE, a DELETE with no `where` (rejected, all three logical rows intact), a correlated-subquery `where`, `set px = px + 100`, a same-schema child slot, `delete … returning` and `update … returning` through the seam, and a rejected delete under `begin … commit`.

### Observed, below the filing bar, not filed

- `update lb.parent set px = 33 where px = 2 returning px` yields **no rows** through a multi-source parent. Reproduced with the referencing foreign key both present and absent, so it is pre-existing and unrelated to this seam — the post-timing RETURNING re-query looks for the captured identities after the key moved out from under them. The `0-returning-mutation-effect` … `4-view-returning-set-op-writes` backlog chain owns the RETURNING-through-fan-out surface and names `runtime/emit/view-mutation.ts`, so this belongs there rather than in a new ticket. Nothing was written to `tickets/.pre-existing-error.md`: no test fails on it.
- `AdvertisingModule` — the `MemoryTableModule` subclass that returns a test-assigned decomposition advertisement — is now copy-pasted verbatim in five spec files (`lens-advertisement`, `lens-enforcement` (this diff's copy), `lens-put-fanout`, `lens-row-local-null-write`, `lens-rowlocal-grouped-probe`). The new block followed an established pattern rather than creating one, and extracting it to `test/util/` would edit four spec files outside this diff, so it was left alone.

### Tests

The nine cases (eight new plus the rewritten no-op test) were re-reviewed against the pay-for-themselves bar; **none were cut and none were added.** Six pin behaviour that changes if the thing they name is removed: the reproduction itself, the decomposition spine with a key spread one column per member, the plan-time no-assigned-column short-circuit (removing it turns an accepted update into an ABORT), the OLD/NEW key-move comparison with its negative, the NEW-image cast (`set px = '1'` reads as a move without it), and the unconditional arity raise.

The two weaker ones were kept deliberately. *"the foreign_keys pragma gates the seam"* is close to wiring, but it is a single assertion mirroring the single-source suite's existing pragma-off case, and the gate is a documented parity contract rather than glue. *"a rejected delete inside a transaction leaves every member table intact, even when the fan-out is ONE base op"* does **not** detect removal of the always-open savepoint — the pre-phase raises before any write, so nothing is left to undo — and the test name and comment are honest that what it pins is the statement-atomicity contract under an explicit `begin … commit`, a different code path from the autocommit rollback the reproduction exercises. It is one statement, and phase 3 makes the savepoint load-bearing underneath it.

### Tripwires

No new tripwires. The two the implementer left are correct and in place: the per-captured-row probe count in `runtime/lens-parent-fk-logical-rows.ts` (collapse into one probe per key over the captured keys, as `runtime/fk-statement-batch.ts` does, if a multi-table parent ever sees large row sets), and the deliberate over-rejection when an assigned value is not re-evaluable, in the planner file. Nothing found in this pass was conditional-but-fine: each finding was either fixed here, already owned by the phase-3 ticket, or a pre-existing general property with no single new site to annotate.

## Validation run

From `C:\Projects\quereus` (uppercase drive letter), after the review's own edits:

- `yarn workspace @quereus/quereus run lint` — clean (eslint + the test-file `tsc` pass).
- `yarn build` — clean.
- `yarn test` — exit 0 in 13m 27s: 11,418 passing / 23 pending in `@quereus/quereus`, every other workspace leg passing, no failures (`tickets/.logs/bug-lens-parent-fk-restrict.review.log`).
- `node scripts/check-docs.mjs` — `Docs OK`. No `docs/invariants.md` entry: the file measures exactly 12,000 words, the published cap.
