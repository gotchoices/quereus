description: Two kinds of join that read one row ahead of their right-hand input used to keep the previously matched row in place while fetching the next ones, so a filter inside that input tested the wrong row and the query returned wrong answers. Both now hand the row back to the filter before fetching and re-claim it before emitting.
architecture: docs/runtime.md#invariant-source-attr-contexts-and-child-pulls
files:
  - packages/quereus/src/runtime/context-helpers.ts             # RowSlot.release() + the `registered` flag
  - packages/quereus/src/runtime/emit/merge-join.ts             # release before RightRunCursor.rowsFor
  - packages/quereus/src/runtime/emit/asof-scan.ts              # emitAsofScanMerge: release at the top of the left-row loop
  - packages/quereus/test/logic/83-merge-join.sqllogic          # merge-join regression case
  - packages/quereus/test/optimizer/asof-scan.spec.ts           # hash-vs-merge equivalence cases + the shared strategy guard
  - docs/runtime.md                                             # § Invariant: source-attr contexts and child pulls
----

# What shipped

A merge join and the merge-strategy asof scan both hold a look-ahead row on their right input. Both re-claimed the context map for that row before every row they emitted, and neither gave it back before pulling the right input again — so a `Filter` inside the right input resolved its columns against the join's *previous* matched right row, dropping or admitting the wrong rows.

`RowSlot` gained `release()`: it deletes the slot's descriptor from the runtime context map but keeps the boxed row and getter, so a later `reactivate()` re-inserts it exactly as the first install did. A `registered` flag makes `release()` and `close()` idempotent and spares a `close()`-after-`release()` a second attribute-index rebuild. `emit/merge-join.ts` releases immediately before the per-left-row advance (every right pull happens inside `RightRunCursor.rowsFor`); `emitAsofScanMerge` releases at the top of the left-row loop, ahead of all three of its right-input peek loops, and re-claims before the NULL-match padding it yields early. `docs/runtime.md § Invariant: source-attr contexts and child pulls` and the `reactivate()` docstring both framed the two mechanisms as an either/or — the reading that produced the bug — and now say that a look-ahead holder needs both.

Implemented in `ticket(implement): bug-merge-join-right-slot-shadows-right-child-filter`; the review pass below sits on top of it.

# Review findings

**Read first, handoff second.** The implement diff was read before the handoff summary. All five release-gate test legs were run. `yarn` could not run workspace scripts in this checkout (`node_modules/.yarn-state.yml` absent while `node_modules/` is populated — an install-state problem, not a repository one), so eslint, both `tsc` configs and the test runner were invoked directly. No `yarn install` was attempted: the checkout is shared with other runners.

## Verified correct

- **The primitive.** `release()` → `RowContextMap.delete` clears the affected attribute-index entries and rebuilds them from the remaining live contexts, handing the IDs to the deepest live one — the right child's own slot. `reactivate()` → `set` overwrites those entries outright, so it wins regardless of map order. `close()` skipping `delete` when already released is equivalent, not a shortcut: `delete` on an absent descriptor recomputes the same winner the `release()` already computed. The `createRowSlot` context tracker is a *slot-lifetime* tracker paired with `close()`, so `release()` correctly does not notify it.
- **Strict mode.** `StrictRowContextMap.delete` drops the descriptor's epoch and installer label, and `assertNoShadow` iterates live map entries only — so a `set()` between a `release()` and a `reactivate()` bumps the epoch of a non-live descriptor without producing a false shadow report. `reactivate()` restores the installer label. All five strict legs green.
- **Every pull is covered.** In merge-join the only right-input pull site is `rowsFor`, and no path reaches it with the slot claimed: a NULL-key left row skips the release but also skips the pull, and LEFT's NULL padding re-claims after it. In `emitAsofScanMerge` the single release precedes all three peek loops. `projectRight` is a positional index remap and reads no context, so the release at the top of the loop does not strand it.
- **Other slot holders were swept, not assumed.** `emit/bloom-join.ts` and `emitAsofScanHash` materialize the right input before the left loop, so their right slot never co-exists with a live right cursor. `emit/join.ts`'s two `reactivate()` calls both follow a child drained to completion. `emit/fanout-lookup-join.ts`'s outer slot never re-claims the index, so it cannot shadow a reader in its own subtree — the same reason merge-join's left slot needs neither call.

## Found and fixed in this pass

- **`test/optimizer/asof-scan.spec.ts`: the boundary-tie case never exercised a merge asof scan.** Its `where t.id = 2` plans the left side through the `id` primary key, whose ordering is not the `ts` prefix the merge rule requires, so the merge leg fell back to hash and the case compared hash with hash. Pre-existing, not introduced by the implement commit, but it is the file the commit touched and the case it added shared the hole. Fixed by dropping the filter (trade 2's exact-match quote is still the tie) and adding an assertion that the two statements disagree, so the comparison cannot pass on two identical row sets.
- **Four copies of the same hash-vs-merge scaffolding, one added by the implement commit.** Collapsed into `collectRows` and `rowsUnderBothStrategies`, which also assert the merge leg really planned a merge. That guard is what exposed the vacuous case above: the asof rewrite is admitted-fragile (an extra predicate in the lateral body declines it outright), so a shape that stops being recognized used to leave both legs on hash silently. Net −56 lines in the spec; all five merge-equivalence cases now provably plan a merge, and the new filtered-right regression was re-confirmed to fail with the asof `release()` removed.
- **The merge-join `NOTE:` mis-stated its own cost.** It claimed "one `delete` per left row" and "same shape of cost as the per-emitted-row `reactivate()`". Both are wrong: the release is skipped for a NULL key and is a no-op when nothing re-claimed the slot since, and `delete` additionally walks the remaining live contexts to rebuild the index where `reactivate()` is a plain `set` — so it is the dearer of the two, and it also runs on advances `rowsFor` answers from its buffered run without pulling. Rewritten to say that, and to say the cost is unprofiled rather than implying `bench:gate` measured it.
- **`RowSlot.set()`'s docstring did not mention the trap the new primitive creates.** After a `release()`, a bare `set()` updates the row but does not restore index ownership — the exact bug shape, now one call away. Added that clause; `release()`'s own docstring already implied it, but `set` is the method a reader reaches for.
- Stray double blank line in the new sqllogic block; one ragged wrap in `docs/runtime.md`.

## Found and parked, not fixed

- **The asof NULL-match `reactivate()` is unobservable in every shape I could build** — the implement ticket's first known gap, independently confirmed rather than taken on trust. Under the merge premise a NULL match or partition value sorts to the front of its partition, so in an unpartitioned plan the branch runs before the right input has been pulled at all and there is no cursor row to shadow it; removing the call changes no test result, checked directly. Only a later partition's leading left row reaches it with the right scan live, and the partitioned fixtures I tried were not promoted to a merge asof scan by the rule at all. The call is right by symmetry with the two paths below it — and those two *are* covered: removing the matched-path `reactivate()` fails `asof-scan.spec.ts:342`, which is what proves the mechanism is observable in these shapes at all. Parked as a `NOTE:` at the site recording that it is kept for symmetry and that no fixture observes it, cross-referenced from `docs/runtime.md`. No ticket: a defensive one-line call on a cold path, correct as written, with the reachability argument now written down so the next reader does not redo the search.
- **The implement ticket's second gap — a multi-row right run with a filtered right input — needs no test.** `rowsFor` returns the whole run buffered, so every right pull of an advance completes *before* the run's first `reactivate()`; within a run the release and the re-claim cannot interleave at all, and a duplicate left key is answered from the buffer with no pull. The shape adds no behaviour over the regression already pinned, so a test for it would restate the implementation.

## Checked, nothing found

- **Error paths and cleanup.** Both emitters' `finally` blocks close both slots and both child iterators on every exit; `close()` after `release()`, `release()` after `close()`, and a double `release()` are all no-ops by the `registered` flag.
- **Docs.** Every file the change touches was re-read against the new code — `docs/runtime.md § Invariant: source-attr contexts and child pulls`, the `reactivate()` / `release()` docstrings, and the two emitters' comments. The one stale claim found is the cost `NOTE:` above. The invariant's closing note that the operator-shadows-child direction is strict-checked and the mirror deliberately is not still holds.
- **Accepted tradeoffs.** No `NOTE: accepted tradeoff` sits at or near any site touched, so nothing was re-argued. `emit/window.ts` and `emit/aggregate.ts` keeping their hand-rolled map manipulation is correct as the implement ticket argued: Window owns a private descriptor it deliberately does not co-tenant with its outer `sourceSlot`, which `createRowSlot` cannot express.
- **Source hygiene.** No file grew out of line with its neighbours — `wc -l`: `merge-join.ts` 356, `asof-scan.ts` 593, `context-helpers.ts` 368, `asof-scan.spec.ts` 379 (down from 435). The comments at both release sites state a constraint and a consequence rather than narrating the statement below them, so none was extracted into a subroutine.
- **No tickets filed, and no tripwire beyond the one above.** Everything found was either minor enough to fix in this pass or already parked at its site. Nothing met the filing bar: no finding named a class-level invariant the code does not already carry, and the `NOTE:` set plus the strict harness cover the conditional concerns.

# Validation

Run from `packages/quereus` on the reviewed tree:

- `node test-runner.mjs` — 11387 passing, 23 pending, 4m
- `node test-runner.mjs --context-strict` — 11390 passing, 20 pending, 4m
- `node test-runner.mjs --fork-strict` — 11367 passing, 43 pending, 4m
- `node test-runner.mjs --repr-strict` — 11397 passing, 13 pending, 4m
- `node test-runner.mjs --columns-strict` — 11387 passing, 23 pending, 4m
- `eslint 'src/**/*.ts' 'test/**/*.ts'` — clean; `tsc --noEmit` and `tsc -p tsconfig.test.json --noEmit` — both exit 0
- `mocha packages/quereus/test/optimizer/asof-scan.spec.ts` — 23 passing; 22 passing / 1 failing with the asof `release()` removed, so the regression still earns its place

The two legs the implement ticket left unverified — `repr-strict` and `columns-strict` — are now run and green. `bench:gate` was not re-run: this pass changed only comments, a docstring and tests, so no gated counter can have moved from the state the implement ticket measured. No pre-existing failure surfaced on any leg, so `tickets/.pre-existing-error.md` was not written; `tickets/.pre-existing-known.md` had its `in-flight` row for this slug removed by the implement commit, which is correct now that `07.7.7` passes under `--context-strict`.

The other workspaces' lint and typecheck legs were not run: nothing outside `packages/quereus` and `docs/` is touched, and `yarn`'s install state in this checkout cannot drive `workspaces foreach`.
