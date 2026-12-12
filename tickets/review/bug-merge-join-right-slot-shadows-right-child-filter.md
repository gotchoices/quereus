description: Two kinds of join that read one row ahead of their right-hand input used to keep the previously matched row in place while fetching the next ones, so a filter inside that input tested the wrong row and the query returned wrong answers. Both now hand the row back to the filter before fetching and re-claim it before emitting.
architecture: docs/runtime.md#invariant-source-attr-contexts-and-child-pulls
files:
  - packages/quereus/src/runtime/context-helpers.ts             # RowSlot.release() + the `registered` flag; reactivate()/release() docstrings
  - packages/quereus/src/runtime/emit/merge-join.ts             # release before RightRunCursor.rowsFor, with the per-left-row NOTE tripwire
  - packages/quereus/src/runtime/emit/asof-scan.ts              # emitAsofScanMerge: release at the top of the left-row loop; reactivate before the NULL-match padding yield
  - packages/quereus/test/logic/83-merge-join.sqllogic          # new merge-join regression case (with a MergeJoin plan assertion)
  - packages/quereus/test/optimizer/asof-scan.spec.ts           # new hash-vs-merge equivalence case with a filtered right input
  - docs/runtime.md                                             # § Invariant: source-attr contexts and child pulls — the two tools are not an either/or
  - tickets/.pre-existing-known.md                              # the `in-flight` row for this slug removed
difficulty: medium
----

# What landed

`RowSlot` (from `createRowSlot` in `runtime/context-helpers.ts`) gained a third lifecycle call, `release()`: it deletes the descriptor from the runtime context map but keeps the slot's boxed row and getter, so a later `reactivate()` re-inserts it at the end of the map's insertion order exactly as the first install did. A `registered` flag makes `release()` and `close()` idempotent and stops a `close()` after a `release()` paying for a second attribute-index rebuild. This is the shared primitive for the tear-down-before-pull half of the invariant, replacing what would otherwise have been a third hand-rolled descriptor delete.

The two streaming joins that keep a look-ahead row on their right input now use it:

- **`emit/merge-join.ts`** releases the right slot immediately before the per-left-row advance. Every pull of the right input happens inside `RightRunCursor.rowsFor`, so one release in front of that call covers the whole advance. The existing per-emitted-row `reactivate()` is unchanged — it is the re-claim, and the comment explaining why it is per row rather than per run stays as it was.
- **`emitAsofScanMerge`** in `emit/asof-scan.ts` releases at the top of the left-row loop, ahead of `leftIter.peek()`, because the right input is peeked from three separate loops (the partition drain and each of the `desc` / `asc` advances). Its early NULL-match / NULL-partition branch now `reactivate()`s before yielding `joinOutputRow`'s NULL padding — once the release exists, that padding would otherwise be invisible and a downstream read of a right column would resolve to the right scan's cursor row instead of NULL. That mirrors the `reactivate()` already present on the matched and padded paths further down.

`emit/window.ts` was deliberately left hand-rolling `demote()` / `promote()`: it owns a private descriptor so it does not co-tenant Window's outer `sourceSlot`, which the shared primitive cannot express. `emit/aggregate.ts` likewise keeps its direct map manipulation.

`docs/runtime.md § Invariant: source-attr contexts and child pulls` previously framed the two tools as a choice "picked by which side must win at the moment of the next pull". That reading is what produced this bug, so the section now says explicitly that an operator holding a look-ahead row needs both, names the two operators that pair them, and lists `release()` as the primitive for `createRowSlot` holders. The `reactivate()` docstring in `context-helpers.ts` had the same either/or wording and got the same treatment, with `release()` documented beside it.

# Use cases to exercise

The contract is: **a `Filter` (or any per-row reader) inside a join's right input resolves its columns against the row it is currently handling, never against the join's previously matched row.**

Worth poking at by hand:

- The merge-join reproduction, which is now a corpus case. Note the two `count(*)` warm-up statements: the planner only costs a merge join once both tables have exact row counts recorded, which a full scan supplies. Without them the plan is a nested-loop join and the case passes vacuously — which is why the case also asserts `MergeJoin` through `query_plan`.
- The same shape with the residual **accepting** rather than rejecting, and with an `order by` above it: both hid the bug before the fix (a yield plus a consumer that cycles its own row context clears the stale claim), so they are the cases that must still be correct, not the ones that catch anything.
- A merge join whose right input filters on a column the join's `on` clause also uses, with duplicate right keys (so a run spans several rows) — the per-emitted-row re-claim and the per-advance release have to interleave correctly across a run, and no test pins a multi-row run with a filtered right input specifically.
- LEFT merge join with NULL left keys mixed in: a NULL-key left row skips the release entirely (there is no right pull that iteration) and, for LEFT, its NULL padding re-claims the slot. The next non-NULL left row releases before pulling.
- Semi / anti merge joins: they expose no right-hand column, so the release is free — but worth confirming the `break` out of the run (which leaves the slot claimed) still behaves.
- The asof merge strategy only becomes reachable below 10 000 right rows via `asof.mergeRowThreshold: 0`, so hand-testing it needs `db.optimizer.updateTuning({ ...DEFAULT_TUNING, asof: { mergeRowThreshold: 0 } })`. A filter inside the lateral body must be written as a nested subquery — an extra predicate directly in the lateral body blocks the asof rewrite altogether.
- The asof NULL-match branch with a downstream reader of a right column: this is the path whose `reactivate()` the fix added, and no test reaches it (see gaps).

# Validation performed

Both reproductions were confirmed failing before the fix and passing after, on this tree:

- `node test-runner.mjs --grep "83-merge-join"` — before: `[83-merge-join.sqllogic:291] Row count mismatch. Expected 1, got 2` (the `v = 99` row came back). After: 1 passing. The plan assertion passed in both runs, so the case really was exercising a merge join.
- `node test-runner.mjs --grep "right input carries a filter"` — before: `expected [ …, { id: 2, bid: null } ] to deeply equal [ …, { id: 2, bid: 2.5 } ]` (merge dropped a match hash found). After: 23 passing across the asof spec.
- `node test-runner.mjs --context-strict --grep "07.7.7"` — passes. This was the release-gate failure.
- `node test-runner.mjs` — full memory corpus green: **11387 passing, 23 pending**, 4m.
- `node test-runner.mjs --context-strict` — full strict corpus green: **11390 passing, 20 pending**, 4m. The `22-boundary-values.sqllogic` strict failure the implement ticket warned about was already fixed at HEAD by the triage commit `2184895d7` (`strict-fork.ts` now compares with `sqlValueIdentical` instead of `===`, so NaN no longer reports as a differing value), so there is **no pre-existing failure to report** and `tickets/.pre-existing-error.md` was not written.
- `node test-runner.mjs --fork-strict` — green, 11367 passing, 43 pending. Run as insurance because `strict-fork.ts` shares the `RowContextMap` subclass whose `set`/`delete` bookkeeping `release()` now drives.
- `eslint 'src/**/*.ts' 'test/**/*.ts'` — clean. `tsc --noEmit` and `tsc -p tsconfig.test.json --noEmit` — both exit 0.
- `node bench/gate.mjs` — **gate passed**, every gated counter matches the reference and all four ratio guards hold. As predicted: the counters are rows, instruction executions and plan shape, none of which this changes.

`yarn` itself could not run scripts in this checkout (`Couldn't find the node_modules state file` — `node_modules/.yarn-state.yml` is absent while `node_modules/` is populated), so lint and typecheck were invoked through `node ../../node_modules/<tool>` directly. That is an environment problem, not a repository one, and it means `yarn check`'s other legs (`test:repr-strict`, `test:columns-strict`, the other workspaces' lint/typecheck) were **not** run here — see gaps.

# Tests added

- `packages/quereus/test/logic/83-merge-join.sqllogic` — the merge-join reproduction: a residual that rejects the first matched right row, plus a `where` that stays a `Filter` above the right index scan. Verifies that the filter sees its own row rather than the join's stale one. Carries two `count(*)` warm-up statements with their own expectations (they make the planner pick a merge join) and a `query_plan` line asserting the plan contains exactly `MergeJoin`, so the case cannot silently stop exercising a merge join.
- `packages/quereus/test/optimizer/asof-scan.spec.ts` — one hash-vs-merge equivalence case with a filter nested inside the lateral body's subquery and deliberately no outer `order by`. Verifies the merge asof scan does not lose a match to the same shadowing. Written in the style of the existing `merge strategy produces identical results to hash …` cases.

No other test was added: `release()` itself is a two-line primitive whose behaviour is entirely observable through these two cases, and a unit test over the context map would pin the mechanism rather than the contract.

# Known gaps — treat as starting points

- **The asof NULL-match `reactivate()` is reasoned, not tested.** It is on the branch that pads and drops a left row whose match column or partition column is NULL. No corpus or spec case reaches that branch under the merge strategy *with* a downstream reader of a right column, so the only evidence it is right is the symmetry with the matched / padded paths below it and the fact that without it the release would make the padding invisible. A reviewer who wants it covered needs a merge-strategy asof over a left input with a NULL match value, whose output a later operator reads a right column from. I did not find a shape that both reaches the branch and observes the slot, and stopped rather than add a test that passes either way.
- **A multi-row right run with a filtered right input is not pinned.** The merge-join case has one right row per key. The interleaving of the per-advance `release()` with the per-emitted-row `reactivate()` across a run of duplicate right keys is covered only by the existing duplicate-key cases, which have no filter in the right input.
- **The `NOTE:` cost claim is structural, not measured.** The release is one context-map `delete` per left row, and `RowContextMap.delete` rebuilds the affected attribute IDs by walking the remaining live contexts. I did not profile it; `bench:gate` shows no counter movement, but its counters are not wall-clock. The tripwire at the site says what to do if merge join ever shows up in a profile.
- **`yarn check` was not run end to end.** Blocked by the broken yarn install state described above, so `test:repr-strict`, `test:columns-strict`, and every other workspace's lint and typecheck legs are unverified here. The three legs I did run (memory, context-strict, fork-strict) are the ones this change can plausibly affect, and the two typecheck configs and eslint for `packages/quereus` were run directly.
- **Only `emit/merge-join.ts` and `emitAsofScanMerge` were audited for the missing release.** `emitAsofScanHash` and the nested-loop `emit/join.ts` were checked and are not affected — neither keeps a look-ahead row open across a re-claim, and `join.ts`'s two `reactivate()` calls both happen after the child in question has been drained to completion. Other `createRowSlot` holders were not swept for the same pattern; the strict harness covers the operator-shadows-child direction corpus-wide, which is the argument that a sweep is not needed, not a sweep.

# Tripwires parked

- `emit/merge-join.ts`, at the release site: the per-left-row context-map `delete` and its index rebuild, pointing at the neighbouring per-emitted-row `reactivate()` `NOTE:` for the collapse-to-per-run remedy if merge join ever profiles hot.

# Board housekeeping done

- `tickets/.pre-existing-known.md`: the `bug-merge-join-right-slot-shadows-right-child-filter | in-flight` row removed — `07.7.7` now passes under `--context-strict`, so leaving the row would tell a future agent not to report a genuine regression there.
