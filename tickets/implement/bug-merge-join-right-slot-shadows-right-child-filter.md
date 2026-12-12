description: Two joins that read one row ahead of their right-hand input keep the previous matched row installed while they fetch the next ones, so a filter inside that input tests the wrong row — returning rows that should have been filtered out, or dropping matches. Both return visibly wrong answers on small queries, and one of them fails the release gate.
architecture: docs/runtime.md#invariant-source-attr-contexts-and-child-pulls
files:
  - packages/quereus/src/runtime/context-helpers.ts              # createRowSlot: add release(); RowSlot interface ~140-185
  - packages/quereus/src/runtime/emit/merge-join.ts              # run loop ~265; release before rightCursor.rowsFor
  - packages/quereus/src/runtime/emit/asof-scan.ts               # emitAsofScanMerge run loop ~405-420 and ~497-510
  - packages/quereus/src/runtime/emit/window.ts                  # hand-rolled demote()/promote() precedent (do not refactor)
  - packages/quereus/test/logic/83-merge-join.sqllogic            # home for the merge-join regression case
  - packages/quereus/test/optimizer/asof-scan.spec.ts            # home for the asof regression case (merge strategy needs a tuning override)
  - packages/quereus/test/logic/07.7.7-join-source-scope-shadowing.sqllogic  # the currently failing strict case
  - docs/runtime.md                                              # § Invariant: source-attr contexts and child pulls
difficulty: medium
repro: verified
----

# What is wrong

Both streaming joins that keep a look-ahead row on their right-hand input — merge join (`emit/merge-join.ts`) and the co-streaming asof scan (`emitAsofScanMerge` in `emit/asof-scan.ts`) — publish each matched right row into their own row context and re-claim the attribute index for it (`rightSlot.set(...)` + `rightSlot.reactivate()`), then fetch further right rows **without releasing that claim first**. Any operator inside the right input that reads one of those same columns per row — a `Filter` is the usual one — resolves the column against the join's previously matched row instead of the row it is currently handling. This is the *operator-shadows-child* half of the invariant in `docs/runtime.md § Invariant: source-attr contexts and child pulls`; the remedy prescribed there is tear-down-before-pull, which `emit/aggregate.ts` and `emit/window.ts` already do.

Why it has stayed hidden: most consumers above a join install and drop their own row context around every row they take (`emit/sort.ts` does, via `withAsyncRowContext`), and that drop rebuilds the attribute index in insertion order, handing the columns back to the right input's own scan. So the stale claim is usually cleared by the next yield. It survives the yield exactly when nothing downstream cycles a context — a merge join whose residual condition **rejects** the row (there is no yield at all), or an asof scan under a plain `Project` with no `ORDER BY` above it.

# Reproductions (both verified, memory mode, no strict flag)

**Merge join** — a row that `where s.v <> 99` must exclude comes back. The two `count(*)` statements are load-bearing: the planner only picks a merge join here once it has recorded exact row counts for both tables, which a full scan does.

```sql
create table mj_shadow_drv (id integer primary key, keep integer);
insert into mj_shadow_drv values (1, 0), (2, 1), (3, 1);
create table mj_shadow_src (id integer primary key, v integer);
insert into mj_shadow_src values (1, 10), (2, 20), (3, 99);

select count(*) as c from mj_shadow_drv;   -- → [{"c":3}]
select count(*) as c from mj_shadow_src;   -- → [{"c":3}]

select d.id, s.v from mj_shadow_drv d join mj_shadow_src s
  on s.id = d.id and d.keep = 1
  where s.v <> 99 order by d.id;
-- correct: [{"id":2,"v":20}]
-- actual:  [{"id":2,"v":20},{"id":3,"v":99}]
```

Walk-through: `d.keep = 1` is the join's residual condition and `s.v <> 99` stays a `Filter` directly above the right-hand index scan. Left row `(1, keep 0)` matches right row `(1, 10)`, which is published into the right slot and then rejected by the residual — so no row is yielded and the claim stays. Left row `(2, keep 1)` then fetches ahead to `(3, 99)`; the filter reads `v` through the join's slot, sees `10`, and admits the row. It is held as the look-ahead, matches left key 3 on the next advance, and is emitted.

**Asof scan (merge strategy)** — a match is lost. Uses the fixtures already in `test/optimizer/asof-scan.spec.ts`, with `asof.mergeRowThreshold: 0` to force the merge strategy (its only reachable trigger below 10 000 right rows) and **no outer `ORDER BY`**, so no `Sort` sits above the asof scan to clear the stale claim:

```sql
select t.id, q.bid from (select id, ts from trades order by ts) t left join lateral (
  select bid from (select ts, bid from quotes where bid <> 2.0) q
  where q.ts >= t.ts order by q.ts asc limit 1
) q on true
-- hash strategy (correct): [{"id":1,"bid":1.5},{"id":3,"bid":1.5},{"id":2,"bid":2.5}]
-- merge strategy:          [{"id":1,"bid":1.5},{"id":3,"bid":1.5},{"id":2,"bid":null}]
```

The filtering subquery inside the lateral body is what puts a `Filter` in the asof scan's right input; an extra predicate written directly in the lateral body instead blocks the asof rewrite altogether, so the nested form is the shape to use.

Under `QUEREUS_CONTEXT_STRICT` both also throw `context-strict: stale-shadow`; `07.7.7-join-source-scope-shadowing.sqllogic` is the existing corpus case that catches the merge-join one (`node test-runner.mjs --context-strict --grep "07.7.7"` from `packages/quereus`).

# The fix

A look-ahead join needs **both** directions of the invariant: release the claim before fetching (so the child wins while it reads its own rows) and re-claim it before each emitted row (so downstream reads the matched row). Only the second half is implemented today.

Add the release half as a slot primitive rather than a third hand-rolled delete: `RowSlot` gains `release()` — delete the descriptor from the context map, keep the slot's row and getter, so a later `reactivate()` re-inserts it at the end of the map's insertion order exactly as now. This is the same demote/promote pair `emit/window.ts` hand-rolls; leave that emitter alone (it deliberately owns a private descriptor so it does not co-tenant Window's outer `sourceSlot`, which the shared primitive cannot express).

The following three hunks are the verified patch — the whole corpus passes with them and both reproductions above return the correct answer:

```
--- packages/quereus/src/runtime/context-helpers.ts     (createRowSlot only)
+	let registered = true;
 	const attrs = Object.keys(descriptor).filter(k => descriptor[parseInt(k)] !== undefined);
 ...
 		reactivate() {
 			rctx.context.set(descriptor, getter, installer);
+			registered = true;
 		},
+		release() {
+			if (!registered) return;
+			rctx.context.delete(descriptor);
+			registered = false;
+		},
 		close() {
-			rctx.context.delete(descriptor);
+			if (registered) rctx.context.delete(descriptor);
+			registered = false;

--- packages/quereus/src/runtime/emit/merge-join.ts
 				if (!hasNullKey(leftRow, leftIndices)) {
+					rightSlot.release();
 					for (const rightRow of await rightCursor.rowsFor(leftRow)) {

--- packages/quereus/src/runtime/emit/asof-scan.ts     (emitAsofScanMerge)
 			while (true) {
+				rightSlot.release();
 				const leftRow = await leftIter.peek();
 ...
 					const padding = joinOutputRow(outerJoinType, false, false, leftRow, projectedRightColCount, rightSlot);
-					if (padding) yield padding;
+					if (padding) {
+						rightSlot.reactivate();
+						yield padding;
+					}
```

Notes on the three sites:

- `merge-join.ts`: every pull of the right input happens inside `RightRunCursor.rowsFor`, which the run loop calls once per left row, so one release immediately before it covers the whole advance. The existing per-emitted-row `reactivate()` is the re-claim and stays exactly as it is — including the comment explaining why it is per row rather than per run. The left-hand pull needs no release: left and right carry disjoint attribute IDs, and nothing in the left subtree can reference a right column. Semi and anti joins expose no right-hand column, so releasing costs them nothing.
- `asof-scan.ts`: the right input is peeked from three separate loops (the partition drain and the `desc` / `asc` advance), so release at the top of the left-row loop — before `leftIter.peek()` — rather than in front of each peek.
- `asof-scan.ts` NULL-match branch: that branch yields `joinOutputRow`'s NULL padding without re-claiming. Once the release exists the padding would be invisible, and a downstream read of a right column would resolve to the right scan's cursor row instead of NULL — so the `reactivate()` shown above is part of the fix, not a drive-by. It mirrors the one already present on the matched / padded paths further down.
- The hash-strategy asof scan (`emitAsofScanHash`) and the nested-loop `emit/join.ts` are **not** affected: neither keeps a look-ahead row open across a re-claim. `join.ts`'s two `reactivate()` calls both happen after the child in question has been drained to completion, and were checked while diagnosing this.

Add a `NOTE:` tripwire at the merge-join release site: the release is one context-map `delete` per left row, and `RowContextMap.delete` rebuilds the index entries for the affected attribute IDs by walking the remaining live contexts. That is the same shape of cost the per-row `reactivate()` already carries (the existing `NOTE:` beside it says what to do if merge join ever shows up in a profile), so this adds a constant — but it is on the per-left-row path and worth recording.

# Docs

`docs/runtime.md § Invariant: source-attr contexts and child pulls` presents the two tools as a choice ("picked by which side must win at the moment of the next pull"). An operator holding a look-ahead cursor needs both, so:

- Say that explicitly, and name `emit/merge-join.ts` and `emitAsofScanMerge` as the operators that pair `release()` with `reactivate()`.
- In the tear-down-before-pull bullet, add `release()` as the primitive for emitters that use `createRowSlot` (`emit/aggregate.ts` and `emit/window.ts` keep their direct map manipulation).
- The `reactivate()` docstring in `context-helpers.ts` says the mirror direction "is resolved by tear-down-before-pull instead" — reword, since reading that as an either/or is what produced this bug; and document `release()` beside it.

# Validation

- `cd packages/quereus && node test-runner.mjs --context-strict --grep "07.7.7"` — passes.
- `cd packages/quereus && node test-runner.mjs` — full memory corpus; was green with the patch above (11386 passing).
- `cd packages/quereus && node test-runner.mjs --context-strict` — green **except** `22-boundary-values.sqllogic`, an unrelated pre-existing failure in the strict harness's own NaN comparison, reported in `tickets/.pre-existing-error.md` (it was masked by `--bail` stopping at `07.7.7` before). Do not chase it here and do not skip it; `yarn check` will not be fully green until it is fixed.
- `yarn bench:gate` (part of `yarn check`): its work counters are rows, instruction executions and plan shape, none of which this changes, so expect no diff. If a counter does move, understand it before considering `bench:accept`.

# Tests to add

Both are reproductions of the defect at the lowest layer that reproduces it, one case each.

- `test/logic/83-merge-join.sqllogic`: the merge-join case above, with its two `count(*)` warm-up statements carrying their own expectations, plus a `select node_type from query_plan(...) where node_type like '%Join%'` line asserting `MergeJoin` (the file already pins plans that way) so the case cannot silently stop exercising a merge join. Verified: `query_plan` reports `MergeJoin` only after the warm-up scans; without them the planner picks a nested-loop join and the case passes vacuously.
- `test/optimizer/asof-scan.spec.ts`: the asof case above as a hash-vs-merge equivalence test, in the same style as the existing `merge strategy produces identical results to hash ...` cases (`db.optimizer.updateTuning({ ...DEFAULT_TUNING, asof: { mergeRowThreshold: 0 } })`). Keep the outer `ORDER BY` off — adding one makes the case pass with the bug present.

# TODO

- Add `release()` to the `RowSlot` interface and `createRowSlot` in `runtime/context-helpers.ts`, with the `registered` flag so `release()` and `close()` are idempotent; document it next to `reactivate()`.
- Release the right slot before the right-input advance in `emit/merge-join.ts`, with the `NOTE:` tripwire about the per-left-row index rebuild.
- Release the right slot at the top of the left-row loop in `emitAsofScanMerge`, and re-claim it before the NULL-match padding yield.
- Add the merge-join regression case to `test/logic/83-merge-join.sqllogic` (with the plan assertion).
- Add the asof hash-vs-merge equivalence case to `test/optimizer/asof-scan.spec.ts`.
- Update `docs/runtime.md § Invariant: source-attr contexts and child pulls` and the `reactivate()` docstring.
- Run the validation list above; report the `22-boundary-values` strict failure as pre-existing rather than fixing or skipping it.
