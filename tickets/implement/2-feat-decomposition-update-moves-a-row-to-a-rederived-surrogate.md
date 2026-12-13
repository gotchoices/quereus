description: When a logical table is stored split across several tables under a hidden row number computed from one of the row's own columns, changing that column currently leaves the row filed under its old number. For storage that declares its number works that way, the row now moves to its new home instead.
prereq: feat-decomposition-declares-a-row-derived-surrogate
architecture: docs/lens-default-mapper.md#update
files:
  - packages/quereus/src/planner/mutation/decomposition.ts  # decomposeUpdate (~807) is the orchestration seam; routeAssignment (~986) carries the accepted-tradeoff NOTE this ticket replaces; memberDeleteOp (~730) / anchorDeleteOp (~761) are reused for the move deletes; anchorPredicate (~2065), singleKeyColumn (~2269), substituteViewColumns (~2241), resolveMemberTable (~2289), columnByName (~667)
  - packages/quereus/src/planner/mutation/decomposition-rekey.ts  # NEW — the whole re-key lowering lives here (both files above are on debt-oversized-source-files)
  - packages/quereus/src/planner/mutation/multi-source.ts  # MS_UPDATE_KEYS_CTE (~135), keyColumnName (~141), capturedValueSubquery (~3092), withKeyCapture (~2249) — the capture substrate, unchanged
  - packages/quereus/src/planner/mutation/capture-correlation.ts  # captureKeyEquality / keyColumnInfo — the NULL-safe equality; the new inequality sibling goes here
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # buildViewMutation (~69) wires decompShape / capturedValues / keyCapture; lensRowLocalDecompositionUpdateConstraints (~740); buildKeyDefault (~1516) is the schema-authored build to mirror
  - packages/quereus/src/planner/mutation/write-row-columns.ts  # the collector the prereq lifts
  - packages/quereus/test/lens-put-fanout.spec.ts  # logicalNameDefaultAd / setupLogicalNameDefault (~1514) is the fixture to copy; its existing in-place test must keep passing unchanged
  - packages/quereus/test/lens-enforcement.spec.ts  # parent-side FK-at-the-logical-row fixtures, for the cascade arm
  - docs/lens-default-mapper.md  # § UPDATE (the paragraph that states today's rule) and § Current limitations
difficulty: hard
----
Promoted from `backlog/` to `plan/` by Nathan Allan, 2026-12-12, with the instruction to plan the capability rather than leave it declined; Lamina's `debt-lens-reparent-of-extension-row-must-re-key` waits on it. This is the plan's output. The declaration the move is gated on is the prereq; here is the write path.

## What changes

For a decomposition whose primary advertisement declares `sharedKey.derivation === 'row-derived'`, an UPDATE through the logical table that assigns at least one logical column the anchor key column's `default` reads:

- re-derives the key for the post-update row, in the same vocabulary the INSERT envelope gives the default (`new.<logicalColumn>`, resolved against the produced logical row; any subquery observes pre-statement state, as on insert);
- **derived key equals the stored key** — the row updates in place, exactly as today;
- **derived key differs** — the row's member rows are deleted at the old key and the post-update logical row is inserted at the new key through ordinary member inserts (anchor first, optional members by presence), so the module sees member deletes and inserts;
- **derived key is NULL** — the row is refused by the anchor's NOT NULL key, atomically, the way an INSERT's NULL surrogate is refused.

Everything else is untouched. A decomposition that does not declare `row-derived`, or a statement that assigns nothing the default reads, lowers to exactly today's base-op list. DELETE and INSERT through a decomposition need no change at all.

## Why no new runtime substrate is needed

The parked ticket recorded "it needs deferred substrate — every delete of the statement must precede every insert, which is the snapshot-consistent multi-member execution the fan-out defers onto". That premise does not hold, and the research behind this plan is mostly establishing why:

1. **The fan-out already runs op-major, in list order.** `runtime/emit/view-mutation.ts` emits each base op as its own sub-program and drives them **sequentially**, awaiting each to completion before the next ("`drainBaseOps` lets base op 1 write every row before op 2 starts" — the comment on `runInFanOutSavepoint`). Each base op is a whole statement over every affected row, not a per-row step. So "all deletes before all inserts" is **ordering the `BaseOp[]`**, nothing more. The within-statement key swap the parked ticket named as unresolvable is resolved by that ordering, not by per-row ordering.
2. **The values the inserts need are already captured before any write.** `buildDecompositionKeyCapture` materializes a projection over the *already-planned get body* into the shared `__vmupd_keys` relation, and the emitter materializes it **before** any base op runs. It is exactly the substrate that makes a both-sides captured update read pre-mutation values. Projecting the post-update logical row and the derived key into it means the move inserts never have to read a member row the move deletes have already removed.
3. **One savepoint already spans the whole fan-out.** `runInFanOutSavepoint` wraps every multi-base-op view mutation and rolls back on every error, so a failed insert at the end of a move undoes the deletes at the start of it.

So the lowering is: extend the capture, narrow today's ops to the rows that stay, and add two new groups of ops.

## The lowering

Let `pred` be the existing anchor-resolvable base-term predicate (`anchorPredicate`), `k0_0` the captured anchor key, and `rk` the capture alias holding the derived key.

**Capture.** Register, through the existing `registerCapturedExpr` carrier `decomposeUpdate` already threads:

- `rk` — the derived key: the anchor key column's `default` AST with every `new.<col>` / bare `<col>` ref spliced to the column's **post-update** value (the statement's assigned value when it assigns that logical column, otherwise a reference to the logical column), then run through `substituteViewColumns` so the whole thing is in base terms over the body scope.
- one alias per logical column the move inserts must write — i.e. every logical column backed by a columnar member — holding its post-update value, lowered the same way.

Nothing in `buildDecompositionKeyCapture` changes except one thing: the derived-key entry must be built in the **anchor base table's schema-authored** context, not the writing statement's. The default's inner table references (`from users__col_id h`) resolve against the schema, never against the statement's CTEs, and against the anchor's schema rather than the view's — the same rule `buildKeyDefault` implements with `schemaAuthoredContext(ctx, anchorSchemaName)`. Widen `CapturedDecompValue` with an optional `schemaName`, and have the capture builder use `{ ...schemaAuthoredContext(ctx, schemaName), scope }` for an entry that carries one. Everything else keeps `{ ...ctx, scope }`.

Because a re-keying statement always registers values, `capturedValues.length > 0` is always true for it, so `buildViewMutation` builds the capture and sets `injectKeyRef` — every base op gets `__vmupd_keys` in scope with no wiring change.

**Partition predicates.** Two anchor-key-correlated `exists` subqueries over the capture, each definite-valued in every NULL case:

```
stays:  exists (select 1 from __vmupd_keys k
                where <captureKeyEquality(k.k0_0, <anchor>.<anchorKey>)>
                  and <nullSafeEqual(k.rk, k.k0_0)>)
moves:  exists (select 1 from __vmupd_keys k
                where <captureKeyEquality(k.k0_0, <anchor>.<anchorKey>)>
                  and <nullSafeDistinct(k.rk, k.k0_0)>)
```

`nullSafeEqual` is `captureKeyEquality` (already in `capture-correlation.ts`). `nullSafeDistinct` is its complement and **has to be written out**: the parser supports only `IS [NOT] NULL/TRUE/FALSE`, not a general `a IS b` (`parser.ts` `isPredicate` backtracks), and `not (a = b or (a is null and b is null))` yields UNKNOWN — hence drops the row — when exactly one side is NULL, which is the case that must *not* be dropped. Emit the three-term disjunction

```
(a is not null and b is not null and a <> b) or (a is null and b is not null) or (a is not null and b is null)
```

as a `captureKeyDistinct` sibling beside `captureKeyEquality`, same nullability gate so constant folding reduces it to a plain `a <> b` when both sides are verified NOT NULL as read. A NULL derived key therefore lands in the **moving** partition, which is what makes it refuse rather than silently stay.

**The three op groups, in this list order:**

1. **In-place, over the staying rows.** Today's emit path verbatim, called with `predStays = combineAnd(pred, stays)`. `pred` is already threaded into every op builder and into `anchorKeySubquery`, and lives in the anchor's scope in both the anchor's own op and the `select <anchorKey> from <anchor> where <pred>` identifying subqueries — so a conjunct correlating on the anchor's key column works in both with **no change to any op builder**. Narrowing is not cosmetic: without it the in-place update would write a moving row's old member rows and could trip a constraint against the row's own destination before the delete removed it.
2. **Move deletes, over the moving rows.** `memberDeleteOp` for every non-anchor member then `anchorDeleteOp`, anchor-last, called with `predMoves = combineAnd(pred, moves)` — the same reuse, including the NULL-safe-stitch `anchorKeyCorrelation` variant and the EAV entity-column arm. The anchor is still intact while the non-anchor deletes run (anchor-last), and `anchorDeleteOp`'s `stripAnchorQualifier` leaves the conjunct's key reference bare, which resolves against its own target. Both builders take an `AST.DeleteStmt` today purely for `contextValues` / `schemaPath` / `loc`; widen the parameter to that three-field subset so the UPDATE statement can supply them.
3. **Move inserts, anchor first.** These are the only genuinely new builders, and they are the one place that **cannot** read a member relation: by the time they run the anchor rows are gone. So they select from the capture directly:

```sql
insert into <member> (<memberKey>, <cols…>)
select k.rk, k.<alias…> from __vmupd_keys k
where <nullSafeDistinct(k.rk, k.k0_0)> [and (k.<alias1> is not null or k.<alias2> is not null)]
```

   Anchor first (members may FK-reference it), then every other columnar member. The optional-member presence filter is the OR-chain over that member's own value aliases, matching the INSERT fan-out's per-row presence gate — a moved row whose optional cell is NULL gets no member row at the new key, which is what the read expects. **No `on conflict` clause**: unlike the optional-member *materialize* insert, a conflict here must raise, so a `do nothing` would silently drop the moved row's member. `forcedMemberOnConflict` (ABORT) already reaches these ops through `buildBaseOp`.

   The `from __vmupd_keys` at the top level of an insert source is the one structural unknown worth proving first. Every existing reader correlates *into* the capture from a subquery (`capturedValueSubquery` builds `from [{ type: 'table', table: { type: 'identifier', name: '__vmupd_keys' }, alias: 'k' }]`), so the name resolution path exists; what is unproven is an INSERT source select resolving it through `ctx.cteNodes`. Spike that in the first hour. If it does not resolve, the fallback is to build these member inserts at **plan** level — a `ProjectNode` over an `InternalRecursiveCTERefNode` carrying the capture descriptor, the way `buildDecompositionInsert` builds its member inserts as plan nodes rather than AST — which costs a `BaseOp`-shaped escape hatch but no new runtime substrate either way.

**Where the decision is made.** `decomposeUpdate` learns everything it needs from what it already has: `shape.storage.sharedKey.derivation`, and the anchor key column's `defaultValue` via `columnByName(view, resolveMemberTable(ctx, shape.anchor).tableSchema, singleKeyColumn(...))`. The set of logical columns the default reads comes from the collector the prereq lifted. Intersect with the statement's assigned columns; empty intersection ⇒ today's path, untouched.

**The accepted-tradeoff NOTE at `routeAssignment` (~988) is replaced**, not deleted: it currently says the surrogate is never re-derived and tells the reader not to re-argue it. Rewrite it to state the rule as it now stands — insert-time by default, re-derived and the row moved when the advertisement declares `row-derived` — and point at the new module. The assignment *to* the shared key column stays rejected; that is an identity write, unrelated.

## What is out of scope

**EAV pivot members on the move path.** A move must re-insert one triple per non-null attribute and delete every triple for the old entity, with the attribute literal spelled as the logical column is declared. The delete side falls out of reusing `memberDeleteOp` (its EAV arm already deletes by entity column); the insert side does not, and an EAV decomposition with a row-derived surrogate is an unlikely combination with no caller. Refuse it at plan time with a precise message when `derivation === 'row-derived'` and any member carries an `attributePivot` **and** the statement would re-key — the capability is parked as `backlog/feat-decomposition-rekey-moves-eav-pivot-triples`. Do not refuse at deploy: a row-derived EAV decomposition whose UPDATEs never assign a read column is perfectly writable.

**Composite shared keys** stay deferred everywhere; the prereq's deploy validation rejects the combination outright.

## Edge cases & interactions

Each names how it is verified.

- **Key swap within one statement** — `update x.Profile set userId = case userId when 1 then 2 else 1 end`, each row deriving the other's old key. Both rows are in the moving partition, every delete runs before every insert, so neither insert collides with the other row's old member rows. **Test arm.**
- **Destination already occupied by a row the statement does not touch.** The occupant's member rows survive the delete group, so the move insert hits the anchor's PK and raises `UNIQUE constraint failed` as ABORT; the fan-out savepoint undoes the deletes. Must not overwrite. **Test arm, asserting the tree is unchanged afterwards.**
- **Two moving rows deriving the same new key** (`set userId = 5` over two rows). Both deletes run, the first insert succeeds, the second conflicts, the statement aborts. Correct — it is a duplicate logical key. **Verified by inspection**; same code path as the arm above.
- **Derived key NULL** (the formula's lookup finds no parent). Lands in the moving partition, deletes fire, then the insert threads NULL into the anchor's NOT NULL key and raises atomically. **Test arm, asserting the tree is unchanged.**
- **Parent-side `on update cascade` reaching a decomposition child.** `issueLensFkAction` (`runtime/foreign-key-actions.ts` ~889) issues an UPDATE against the logical child view, which re-enters `buildViewMutation` — so this is reachable, not hypothetical. The cascade sets the child's FK column, the lookup finds the same parent (its surrogate did not change), the derived key equals the stored key, and the child updates in place. **Test arm** — copy a parent-side-FK fixture from `test/lens-enforcement.spec.ts` and give the child a row-derived decomposition.
- **A statement that assigns a read column *and* other columns.** The other columns' assignments ride the staying partition's in-place ops and the moving partition's captured post-update values alike — the capture projects the post-update value of every logical column, so one lowering covers both. **Verified by inspection** plus the first arm (the fixture's optional `bio` column moves with the row).
- **Optional member absent on a moved row.** Its value aliases are all NULL in the capture (the get body null-extends an absent optional member), the presence OR-chain is false, no member row is inserted at the new key. **Test arm** (fold into the move arm: move a row with no `bio`).
- **Stored key already drifted from the formula** (written directly to the basis, or by an UPDATE before this ticket). The partition compares derived against stored, so such a row *moves* on the first UPDATE that assigns a read column — a repair. The engine does not audit stored keys otherwise. **Document in § UPDATE**; no test.
- **Invisible logical rows** (an anchor row whose mandatory member is missing, dropped by the body's inner join). The capture is built over the get body, so an invisible row is absent from it; both partition predicates are `exists` over the capture, so an invisible row is neither moved nor narrowed into the staying set — today's in-place ops filter off the anchor subquery, which **includes** it. That divergence is already a documented boundary in § Current limitations; the re-key path is strictly tighter. **Record as a `NOTE:` at the partition-predicate builder** so the next reader sees the two seams differ deliberately.
- **Row-local lens CHECKs.** `lensRowLocalDecompositionUpdateConstraints` dedupes its deferred logical-row re-reads by `relation:correlation`, so the new DELETE ops contribute an `OLD`-correlated probe per member and the new INSERT ops a `NEW`-correlated one — the NEW probe re-reads the logical row at the new key (the post-move image, which is what the check is about) and the OLD probe at the old key, which after the move is genuinely free and so passes vacuously, as it does for the all-null-assignment member DELETE today. **Verified by inspection**; add one arm only if the fixture's logical table can carry a cheap row-local CHECK without a second fixture.
- **Child-side FK, set-level and parent-side-FK lens constraints.** `constraintsForOp` gates by owning relation identity, and the new ops target the same member relations as the existing ones, so routing is unchanged. **Verified by inspection.**
- **Behind `@quereus/isolation`** (which is how Lamina runs). The move inserts read the capture, already materialized, so the wrapper's per-table staging cannot affect their source; the insert's conflict detection against the just-deleted rows is read-your-own-writes, which the wrapper provides. **Verified by inspection**, plus `yarn test:store` for the store path. Say so in the handoff — the end-to-end check lives in Lamina's repo.
- **RETURNING** through a decomposition is still rejected at the top of `decomposeUpdate`, so a moved row needs no re-query. **Verified by inspection.**
- **`bug-surrogate-key-default-still-built-in-the-wrong-vocabulary`** (open, backlog) is adjacent but not touched: it is about a *direct* write to the anchor member rebuilding the default in the base-table vocabulary. The re-derivation this ticket builds is a third consumer of the *logical* vocabulary build, so it neither widens nor narrows that defect. Mention it in the handoff; do not try to fix it here.
- **File size.** `decomposition.ts` (2,328 lines) and `view-mutation-builder.ts` (2,002) are both on `debt-oversized-source-files`. The new lowering goes in `planner/mutation/decomposition-rekey.ts`, exporting a small surface — the plan-time analysis, the two partition predicates, and the move-insert builders — with `decomposeUpdate` orchestrating and reusing its own private delete builders.

## Tests

Two in `packages/quereus/test/lens-put-fanout.spec.ts`, over a new fixture copied from `logicalNameDefaultAd` / `setupLogicalNameDefault` with `derivation: 'row-derived'` added. The existing *sources the surrogate at insert time and leaves it alone on update* test keeps its fixture **unchanged** and must keep passing — that is the compatibility assertion, and it is free.

- **the move** — one `it` with deliberately order-dependent arms over one database (the pattern the prereq's review blessed, for the same reason: later arms assert state the earlier ones produced). Move a row with an optional cell, assert it lives at the new parent's id and the old id reads free and the optional member moved with it; move a row *without* the optional cell and assert no member row at the new key; the one-statement swap; the cascade case landing in place; a statement assigning a column the default does not read landing in place.
- **the refusals** — one `it`, with a pristine fixture per arm so "nothing changed" is assertable: destination already occupied, and derived key NULL.

That is the reproduction of the asked-for capability at the lowest layer that exercises it, on logic with real branching. Nothing else earns a test: the partition predicates, the capture plumbing and the op ordering are all observable only through these behaviours, and the EAV refusal is one message on a static gate.

## TODO

**Phase 1 — prove the shape**

- Spike the `insert into <member> … select … from __vmupd_keys` resolution through `ctx.cteNodes`. If it does not resolve, switch the move inserts to plan-level nodes over an `InternalRecursiveCTERefNode` before writing anything else.
- Add `captureKeyDistinct` beside `captureKeyEquality` in `capture-correlation.ts`, with the three-term disjunction and the same nullability gate; docblock why `not (…)` and a general `IS` are both unavailable.

**Phase 2 — the lowering**

- New `planner/mutation/decomposition-rekey.ts`: the plan-time analysis (is this a re-keying UPDATE; which logical columns the default reads; the EAV refusal), the derived-key and per-logical-column capture expressions, the `stays` / `moves` predicates, and the move-insert builders.
- Widen `CapturedDecompValue` with an optional `schemaName`; have `buildDecompositionKeyCapture` build such an entry under `schemaAuthoredContext`.
- Widen `memberDeleteOp` / `anchorDeleteOp`'s statement parameter to the `contextValues` / `schemaPath` / `loc` subset.
- Wire it into `decomposeUpdate`: three op groups in order, with the no-re-key path byte-identical to today.
- Replace the accepted-tradeoff `NOTE:` at `routeAssignment`.

**Phase 3 — docs and tests**

- `docs/lens-default-mapper.md` § UPDATE: replace the "an UPDATE never re-derives a surrogate shared key either" paragraph with the rule as it now stands — insert-time by default; `derivation: 'row-derived'` re-derives and moves; the three outcomes (in place / moved / refused); the stored-key-drift note; and that the delete-before-insert ordering is base-op ordering under the fan-out savepoint. § Current limitations: drop nothing that is still true, add the EAV-on-the-move-path deferral pointing at the backlog slug.
- `docs/determinism.md`: the prereq's unconditional determinism check on a row-derived default belongs beside the existing write-arm qualification, if the prereq did not already put it there.
- Tests as above.
- `yarn workspace @quereus/quereus run test`, `lint`, `typecheck`. Run `yarn test:store` too — this ticket changes the sequence of base writes a module sees, which is exactly what the store leg exercises differently.
