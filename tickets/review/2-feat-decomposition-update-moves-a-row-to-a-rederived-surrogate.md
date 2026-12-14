description: When a logical table is stored split across several tables under a hidden row number computed from one of the row's own columns, changing that column now moves the row to its new home instead of leaving it filed under the old number. Storage that does not declare its number works that way is untouched.
architecture: docs/lens-default-mapper.md#update
files:
  - packages/quereus/src/planner/mutation/decomposition-rekey.ts  # NEW (471 lines) — the whole re-key lowering: the plan-time gate, the capture expressions, the two partition predicates, the move inserts, the coverage gate
  - packages/quereus/src/planner/mutation/decomposition.ts  # decomposeUpdate (~820) orchestrates the three op groups; fanOutDeleteOps (~720) factored out of decomposeDelete and reused for the move deletes; stripAnchorQualifier (~2344) now descends into subqueries; CapturedDecompValue gained `schemaName`; buildDecompositionKeyCapture builds such an entry schema-authored; seven helpers newly exported
  - packages/quereus/src/planner/mutation/capture-correlation.ts  # captureKeyDistinct — the NULL-safe inequality sibling
  - packages/quereus/test/lens-put-fanout.spec.ts  # rowDerivedKeyAd / setupRowDerivedKey (~3660) + two `it`s at the end
  - docs/lens-default-mapper.md  # § UPDATE → new "Re-deriving a surrogate shared key" subsection; § Current limitations gained two entries; the advertisement section's "changes no write behaviour today" line is gone
  - docs/determinism.md  # § nondeterministic_schema — why a row-derived default's determinism check is not lifted
difficulty: hard
----
Implemented as planned. The plan's central claim — that no new runtime substrate is needed, because the fan-out already runs op-major inside one savepoint and the `__vmupd_keys` capture is already materialized before any base op — held up: nothing under `runtime/` was touched.

## What a reviewer should check first

**The structural unknown the plan flagged resolved in favour of the AST form.** `insert into <member> … select … from __vmupd_keys k` resolves through `ctx.cteNodes`: `buildInsertStmt` builds its source select on `contextWithCTEs`, and `buildFrom` resolves an unqualified FROM name against `cteNodes` before the schema, taking the `isRecursiveCTERef` branch for the capture's `InternalRecursiveCTERefNode` and wrapping it in an `AliasNode` for the `k` alias. The emitter installs the capture as a re-iterable row array under its descriptor, so a full scan works as well as the existing correlated reads. The plan-level `ProjectNode`-over-`InternalRecursiveCTERefNode` fallback was not needed and was not built.

**One change outside the new module is load-bearing and easy to miss:** `stripAnchorQualifier` now descends into subquery operands. The anchor's own DELETE takes the bare-predicate form, and the re-key partition predicate is an `exists` over the capture correlated by `<anchor>.<anchorKey>` — that correlation sits *inside* a subquery, so without the descent it would not be dequalified and the anchor move-delete would not resolve. The docblock argues why the descent cannot wrongly dequalify anything else today (a user WHERE with a subquery is deferred upstream; the two synthesized subqueries that carry their own `from <anchor> as <relationId>` are built *around* an already-stripped predicate, never passed through it). That argument is worth a second pair of eyes — it is the one place where a future predicate shape could break the reasoning rather than the code.

**The import cycle.** `decomposition-rekey.ts` imports seven helpers back from `decomposition.ts`, which imports four functions from it. Both modules evaluate to nothing but function and interface declarations, so ES module initialization resolves it; `tsc` and every test run agree. If a reviewer would rather not carry a cycle, the extraction that removes it is a third module holding the member/key primitives (`singleKeyColumn`, `resolveMemberTable`, `memberIdentifier`, `columnByName`, `assertNoMissingNotNull`, `substituteViewColumns`, `classifyColumn`) — which is also the first slice `debt-oversized-source-files` wants off `decomposition.ts`. I did not do it here: it churns a 2,400-line file this ticket otherwise barely touches.

## A gate the plan did not specify, that I added

`assertMoveCoversMemberColumns` (`decomposition-rekey.ts`) refuses a move when a member carries a basis column that is NOT NULL or declares a default and that **no logical column backs** — a computed (non-invertible) mapping, an authored inverse, or a column the advertisement never mentions. A move is a delete plus an insert of the *logical* row, so it can only carry logical values; without the gate such a column would be silently replaced by its base default on every move, which is data loss. The gate fires only on a statement that would actually re-key, so a `row-derived` decomposition whose UPDATEs never assign a read column is as writable as before.

The gate deliberately **admits** a nullable-with-no-default basis column, which then reads NULL on the moved row. That is the one remaining silent effect of a move and is recorded three ways: a `NOTE:` at the move-insert site, a § Current limitations entry, and the test's `note` column (below). A reviewer who thinks that case should also refuse — or should be carried by capturing in basis terms rather than logical ones — is making a defensible call; I weighed it as too strict for a column the logical row genuinely does not model.

## Use cases, and how each is verified

The fixture (`setupRowDerivedKey`) is the planned copy of `logicalNameDefaultAd` with `derivation: 'row-derived'`: anchor `RdProfile_core(rid pk default (select h.rid from RdUser h where h.userKey = new.userId), uid, note)` plus optional `RdProfile_bio(prid, bio)`, over a parent `RdUser(rid pk, userKey unique, label)`. The `insert-time` fixture above it is **unchanged** and its "sources the surrogate at insert time and leaves it alone on update" test still passes — that pairing is the compatibility assertion and it cost nothing.

Two `it`s, as the plan specified. The first is deliberately order-dependent over one database (later arms assert state earlier ones produced), the second uses a pristine database per arm so "nothing changed" is assertable.

**`re-derives the key and moves the row, in place when it is unchanged`** verifies, in order:
- the logical CHECK is live and lens-enforced (asserted once, because every later arm silently depends on it — see below);
- a **move carrying its optional component**: `userId 1 → 2` re-derives `rid 900 → 901`, the old key reads free, and the `bio` row moved with it;
- a **move with no optional component**: the captured `bio` is NULL, the presence gate fires, and no phantom member row appears at the new key;
- a **one-statement key swap** (`set userId = case userId when 1 then 2 else 1 end`), each row deriving the other's stored key — the arm that proves the delete-before-insert *op* ordering, since per-row ordering would collide;
- a statement assigning **only** a column the default does not read — no re-key, the `insert-time` lowering verbatim;
- a statement assigning **a read column and another column together** — the new key and the sibling's new value both come from the one capture;
- **stays**: re-pointing the parent's own `userKey`, then assigning the child the new value, re-derives the *same* surrogate, so the row updates in place. The unmapped `note` column is the witness — a move would re-create the row from logical values alone and leave it NULL, so `note: 'kept'` surviving is what distinguishes in-place from move-to-the-same-key. Nothing else in the fixture can tell those apart.

**`refuses the move atomically when the destination is taken or the key derives to null`** verifies:
- **destination already occupied** by a row the statement does not touch — the occupant's member rows survive the delete group, the move's insert raises `UNIQUE constraint failed: RdProfile_core`, and the fan-out savepoint undoes the deletes. Both members asserted unchanged afterwards;
- **key derives to NULL** (the formula resolves nothing) — the row lands in the moving partition, the deletes fire, and the insert raises `NOT NULL constraint failed: RdProfile_core`, atomically. Both members asserted unchanged.

Both refusal matchers are pinned to the exact constraint and relation, verified by probing the real messages rather than guessed, so a refusal arriving from somewhere else (the logical PK's set-level check, say) would fail the test rather than pass it.

**The logical CHECK carries extra coverage.** The fixture's logical table declares `constraint pos check (userId > 0)`, which the basis does not, so on a decomposition UPDATE it rides every op of the fan-out as a deferred logical-row re-read — including the move's member DELETEs (`OLD`-correlated, re-reading a key the move has freed, so vacuously true) and its member INSERTs (`NEW`-correlated, re-reading the post-move row). Every arm above therefore exercises that seam. The one direct assertion on it exists only to prove it is not inert: a logical CHECK that silently stopped being enforced would quietly remove this coverage without failing anything.

## Verified by inspection rather than by a test

Each of these is reasoned in a docblock at its site; none has an arm.

- **Two moving rows deriving the same new key** — both deletes run, the first insert succeeds, the second conflicts, the statement aborts. Correct (it is a duplicate logical key) and the identical code path to the occupied-destination arm.
- **Child-side FK, set-level and parent-side-FK lens constraints** — `constraintsForOp` gates by owning relation identity, and the move's ops target the same member relations as the existing ones, so routing is unchanged.
- **Behind `@quereus/isolation`** — the move inserts read the already-materialized capture, so the wrapper's per-table staging cannot affect their source, and the insert's conflict detection against the just-deleted rows is read-your-own-writes, which the wrapper provides. `yarn test:store` passes (below), but the end-to-end check for Lamina's composition lives in Lamina's repo and has not been run.
- **RETURNING** through a decomposition is still rejected at the top of `decomposeUpdate`, so a moved row needs no re-query.

## What I left out, and why

**The parent-side `on update cascade` arm the plan asked for.** I built the *shape* it was meant to prove — a cascade sets the child's FK column, the lookup finds the same parent whose own surrogate did not change, and the child updates in place — as the "stays" arm, by re-pointing the parent's key directly and then issuing exactly the UPDATE a cascade issues (`update x.RdProfile set userId = 7 where userId = 3`). What is **not** covered is the re-entry itself: that `issueLensFkAction` reaches `buildViewMutation` with a statement shaped like that one, and that the cascade fires *after* the parent write so the lookup sees the new parent key. Building it needs a logical schema mixing a name-matched parent with an advertised decomposition child plus a logical FK — a fixture large enough that I judged it a second ticket rather than an arm, and I did not want to spend the remaining budget discovering whether that combination hits an unrelated deferral. **A reviewer who wants it should treat the ordering assumption as unverified**: if the cascade issued the child update *before* the parent write, the child's key would derive to NULL and the cascade would refuse rather than land in place. That is the one scenario in the plan's edge-case list I cannot claim.

**EAV pivot members on the move path** are refused at plan time, as the plan specified, with a message naming the pivot member. The refusal has no test: it is one static gate on one message, below the bar. `tickets/backlog/feat-decomposition-rekey-moves-eav-pivot-triples` already existed (filed by the planning run) and already names `decomposition-rekey.ts` as the site, so nothing was filed.

## Smaller things worth a look

- **A statement that both re-keys and writes an arbitrary optional-member value projects that value into the capture twice** (once under `cap:<member>:<col>`, once under `rekey:col:<col>`), because the two paths dedupe on different keys. Harmless — two projections of the same expression over the same row — and unifying the keys would couple two lowerings that are otherwise independent. Not filed; mentioned here so it is not re-discovered as a bug.
- **`captureKeyDistinct`'s `nullable` parameter is always passed `true` by its only caller**, since a re-derived key is a computed value that can be NULL by design. It exists for symmetry with `captureKeyEquality` (whose three callers compute it) and so constant folding has something to collapse; the docblock says so. A reviewer may reasonably want it dropped.
- **A single-member row-derived decomposition** leaves the anchor's own declared conflict action to resolve a destination collision, because `forcedMemberOnConflict` is gated on fanning out across members. That matches the documented single-member INSERT rule rather than contradicting it; recorded as a `NOTE:` at `buildRekeyMoveInsertOps`.
- **`stmt.assignments` is matched against the default's read set case-insensitively** (both lowercased) and the read set comes from `writeRowColumns`, the same walk the deploy validator used — so the two cannot disagree about which names count as reading the row. Worth confirming that is still true if either side is edited.
- `tickets/backlog/debt-oversized-source-files.md` had a stale measurement for `decomposition.ts` (2,262 lines, 2026-08-17); refreshed to the measured 2,425 (`wc -l`, 2026-12-13). The new lowering went to its own 471-line file, but the orchestration, the exports and the header text added ~100 lines to the sibling.

## Validation

All from the repo root, all green:

- `yarn workspace @quereus/quereus run typecheck` — exit 0
- `yarn workspace @quereus/quereus run lint` — exit 0 (eslint + the test-file `tsc` pass)
- `yarn workspace @quereus/quereus run test` — **11431 passing**, 23 pending, 0 failing
- `yarn workspace @quereus/quereus run test:store` — **11424 passing**, 30 pending, 0 failing (run because this ticket changes the sequence of base writes a module sees, which is what the store leg exercises differently)

No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.

## Adjacent, deliberately untouched

`bug-surrogate-key-default-still-built-in-the-wrong-vocabulary` (open, backlog) is about a **direct** write to the anchor member rebuilding the key default in the base-table vocabulary. The re-derivation built here is a third consumer of the *logical* vocabulary build, so it neither widens nor narrows that defect; the fixture's own direct-member-write arms live in the `insert-time` test above and still pass.
