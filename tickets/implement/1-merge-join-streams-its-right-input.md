description: A merge join reads its whole right-hand table into memory before it looks at a single row of the left one, so a join whose left side turns out to be empty — or to cover only the first few keys — still reads the other table end to end. Make it read the two sides side by side and stop as soon as either one runs out.
architecture: docs/optimizer-joins.md#merge-join
files:
  - packages/quereus/src/runtime/emit/merge-join.ts   # the only site to change: `run`, ~l.123-134 collects every right row before the left loop starts
  - packages/quereus/src/runtime/emit/join-output.ts   # `joinOutputRow` — left/anti padding, used unchanged
  - packages/quereus/test/logic/83-merge-join.sqllogic   # existing semantics coverage (results), regression guard
  - packages/quereus/test/logic/91-merge-join-edge-cases.sqllogic   # existing edge-case coverage: self-joins, residual conditions, NULL keys, many-to-many — the guard for this rewrite
  - packages/quereus/test/plan/_helpers.ts   # `planRows` / `allRows` for a new spec
  - docs/optimizer-joins.md   # ~l.136: "Materializes the right side into an array for run detection" is the sentence this ticket falsifies
repro: verified
----

# What happens

`emitMergeJoin`'s generator opens with

```ts
const rightRows: Row[] = [];
for await (const row of rightSource) {
	rightRows.push(row);
}
```

and only then starts `for await (const leftRow of leftSource)`. Two consequences:

- **An empty left side still costs a full right-side read.** Nothing about the left input is known when the right side is drained, so a join that will produce no rows at all has already pulled every row of the right table through the engine.
- **A left side that only covers the first few keys costs the same.** The pointer walk (`rightIdx`) never advances past the largest left key, so the merge itself stops early — but the rows were all read before the walk began.

The reverse case is bounded but also unhandled: once `rightIdx` reaches the end of `rightRows`, no later left row can match, yet the loop keeps draining the left input. For `inner` and `semi` that work produces nothing.

Memory is the third consequence: the whole right side is held at once, so a merge join over a large sorted input buffers it in full.

## Measured (current tree, memory module)

Fixture, with `pragma cardinality_feedback = false` and `pragma auto_analyze = false` so the plan does not depend on what ran earlier in the session:

```sql
create table small (id integer primary key);
create table big (id integer primary key, v integer);
-- big: 2000 rows, ids 1..2000
select s.id, b.v from small s join big b on b.id = s.id;
```

Both sides are primary-key index scans, so the plan is `MERGEJOIN` over two `INDEX SCAN`s in both of the cases below. Rows pulled from `big`, counted with `select operation, count(*) from row_trace(?) group by operation`:

| `small` holds | result rows | `IndexScan(big)` today | expected after this change |
| --- | --- | --- | --- |
| no rows | 0 | 2000 | 0 |
| ids 1, 2, 3 | 3 | 2000 | 4 (keys 1–3 plus the one lookahead row that ends the last run) |

The three-table shape in the originating report (`Boundary ⋈ CutLimit ⋈ Entity`, the two small tables empty, `Entity` 1,501 rows) reads 1,501 `Entity` rows to return nothing, for the same reason: the outer merge join's left input is the empty inner merge join, and its right input is the `Entity` scan.

# The change

Stream both inputs and buffer only the current run of equal right-hand keys.

State per execution: the left iterator, the right iterator, `run: Row[]` (the right rows whose key equals the run's key), and `pending: Row | null` (one lookahead right row, already read but belonging to a later key).

For each left row, in the left input's ascending key order:

- A left row with a NULL in any key column matches nothing (as today) and must not disturb the right-hand state.
- Otherwise compare the left key with the buffered run's key:
  - **equal** — reuse `run` as it stands (this is what makes duplicate left keys produce the same cross-product they do today);
  - **below the run** — no match; keep `run` buffered, since a later left row may still equal it (it cannot, given ascending left input, but the branch costs nothing and keeps the comparison total);
  - **above the run, or no run buffered** — clear `run`, then pull right rows (starting from `pending`): skip NULL-key rows, discard rows whose key is below the left key, collect rows whose key equals it into `run`, and stop at the first row whose key is above it — holding that row in `pending`. Stopping also happens when the right input is exhausted.
- Emit from `run` exactly as today: set the right row slot, evaluate the residual sub-program when present, break on the first match for `semi` / `anti`, then `joinOutputRow` for the left/anti padding.
- **For `inner` and `semi` only**, once the right input is exhausted and `run` is empty, break out of the left loop: no later left row can match and neither type emits an unmatched row. `left` and `anti` must keep draining the left input, because their unmatched rows are output.

The empty-left case then costs nothing on the right, because nothing is read from the right input until a left row asks for it.

Memory becomes the largest run of equal right-hand keys instead of the whole right side.

## Details that are easy to get wrong

- **Close both iterators.** The current code uses `for await` on both sides, so abandoning the generator closes them. With explicit iterators, the existing `finally` (which closes the two row slots) must also call `return?.()` on each iterator, and must do so even when one of them already threw.
- **NULL keys on the right.** `compareKeys` returns `null` when either side's key column is NULL, which today's advance loop treats as "skip this right row" and today's run-collection loop treats as "end of run". Keep skipping during the advance; a NULL reached while collecting a run should also skip rather than end the run, which is the same decision the advance loop already makes and cannot change any answer for a properly sorted input (ASC sorts NULLs to one end).
- **The residual sub-program** is evaluated per candidate pair and may be a promise; keep the `raw instanceof Promise` fast path.
- **`semi` / `anti` break out of the run loop on the first match**, so `matched` must be set before the break, as today.

## One behaviour change worth knowing

A right-side scan that is now abandoned early no longer enumerates its table, so cardinality feedback records a *lower bound* for that table where it used to record an exact count (`docs/progressive-optimizer.md` §3.1: natural exhaustion records a count, an early `return()` records a floor). That is the honest outcome — the engine genuinely no longer knows the table's size — but it means a statement that used to teach the planner a table's exact size by merging over it may stop doing so. Watch for it in suite failures rather than assuming a test is wrong.

# Scope notes

- Do not touch the planner. Whether a merge join is the right plan for these shapes is two separate tickets (`exact-row-counts-of-small-tables-are-recorded`, `monotonic-merge-join-prices-a-per-row-seek`); this one makes the emitter cheap whichever plan is chosen.
- The emitter's premise — both inputs arrive sorted ascending under the key comparator — is unchanged and must stay stated where it is.
- `MergeJoinNode.computePhysical` and the ordering/monotonic properties it advertises are unaffected: the output order is still the left input's.

# TODO

- Rewrite `run` in `packages/quereus/src/runtime/emit/merge-join.ts` to the streaming form above, keeping `compareKeys`, the comparator resolution, the row slots and `joinOutputRow` as they are.
- Add the early break for `inner` / `semi` when the right input is exhausted and no run is buffered.
- Close both iterators in the `finally`.
- Update `docs/optimizer-joins.md` § Merge Join: the **Algorithm** bullet (it currently says the right side is materialized into an array) and a sentence on the memory bound and on stopping when either input ends.
- Add one test that counts rows read, in a new `packages/quereus/test/runtime/merge-join-streaming.spec.ts` (or alongside the existing merge-join plan tests if that reads better): build the two-table fixture above with `pragma cardinality_feedback = false` and `pragma auto_analyze = false`, assert the plan is a `MERGEJOIN` over two index scans **first** (so the test fails loudly if the plan changes rather than passing vacuously), then assert the `row_trace` count of `IndexScan(big)` for the empty case and the three-key case, and assert the result rows.
- Run `yarn workspace @quereus/quereus run test` (the two `*-merge-join*.sqllogic` files are the semantics guard) and `yarn workspace @quereus/quereus run lint`.
