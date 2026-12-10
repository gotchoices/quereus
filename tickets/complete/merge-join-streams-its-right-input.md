description: A merge join used to read its whole right-hand table into memory before looking at a single row of the left one. It now reads the two sides side by side and stops as soon as either one runs out, so a join whose left side is empty reads nothing from the right table.
architecture: docs/optimizer-joins.md#merge-join
files:
  - packages/quereus/src/runtime/emit/merge-join.ts   # `RightRunCursor`, `hasNullKey`, the rewritten `run`
  - packages/quereus/src/runtime/async-util.ts   # new shared `closeIterator`
  - packages/quereus/src/runtime/emit/asof-scan.ts, bloom-join.ts, eager-prefetch.ts, fanout-lookup-join.ts   # same cleanup seam, one spelling
  - packages/quereus/test/runtime/merge-join-streaming.spec.ts   # the four read-count cases
  - docs/optimizer-joins.md, docs/runtime.md, docs/progressive-optimizer.md
----

# What landed

`emitMergeJoin` no longer collects the right input into an array before reading the left. It drives both inputs with explicit iterators and buffers only the current run of equal right-hand keys.

**`RightRunCursor`** (module scope in `merge-join.ts`) owns the right iterator and three pieces of state: `run` (the right rows whose key equals the key it is parked on), `pending` (one lookahead row, already read but belonging to a later key), and `drained`. Its `rowsFor(leftRow)` returns the rows matching a left key: it reuses `run` when the left key repeats, keeps `run` buffered when the left key is *below* it, and otherwise clears `run` and pulls — skipping NULL-key right rows, discarding rows below the left key, collecting equal ones, and stopping at the first row above the left key, which it holds in `pending`. Nothing is read until the first `rowsFor`, which is what makes an empty left side free.

**Early stop in the other direction.** `atEnd` (drained, no pending, empty run) means no later left key can match. INNER and SEMI break out of the left loop on it; LEFT and ANTI keep draining, because their unmatched rows are output.

**Both iterators are closed** in the `finally`, and both are acquired *inside* the `try` so a throw from one still closes the other.

**Row-context re-claim.** Streaming the right input leaves the right subtree's own scan open while the join emits, and the scan's row context wins the attribute index for the IDs it shares with the join's right-row slot (`RowContextMap.attributeIndex` is last-`set`-wins; `slot.set(row)` does not re-claim it). The old code was accidentally immune because it drained the right side first. `rightSlot.reactivate()` before each emitted row — and for the LEFT null padding — is the documented *child-shadows-operator* resolution (`docs/runtime.md` § "Invariant: source-attr contexts and child pulls"), the same tool `emit/asof-scan.ts` uses. It has to be per emitted row, not once per advance; see the findings below.

# Measured (from the implement stage)

Fixture with `pragma cardinality_feedback = false` and `pragma auto_analyze = false`; `big` holds ids 1..2000; both sides are primary-key index scans, so the plan is `MERGEJOIN` over two `INDEX SCAN`s in every row. Counts are `row_trace()` rows per operation.

| shape | result rows | before | after |
| --- | --- | --- | --- |
| `small` empty, inner | 0 | `IndexScan(big)` = 2000 | 0 |
| `small` = 1,2,3, inner | 3 | `IndexScan(big)` = 2000 | 4 |
| `small` = 1..5, `big` = 1 row, inner | 1 | `IndexScan(small)` = 5 | 2 |
| `small` = 1..5, `big` = 1 row, **left** | 5 | `IndexScan(small)` = 5 | 5 (unchanged, deliberately) |

Memory is now the largest run of equal right-hand keys instead of the whole right input. No test asserts that — no seam measures it; it follows from `RightRunCursor` holding only `run` + `pending`.

# Tests

`packages/quereus/test/runtime/merge-join-streaming.spec.ts`, four cases, each asserting the plan is a merge join over the two index scans *and* the result rows before asserting any count — so neither a plan change nor "read nothing by returning nothing" can make a count pass vacuously: the empty-left headline case, the read-only-as-far-as-the-last-left-key case (which is also what proves the `IndexScan(big)` label is real), the inner-join early break, and the left-join contrast that keeps the break honest about its type gate.

The row-context behaviour is pinned by the existing suites, not by a new test — verified in review by disabling the re-claim, which fails `83-merge-join.sqllogic`, `91-merge-join-edge-cases.sqllogic` and `07.5-window.sqllogic`.

# Review findings

**Read first:** the implement-stage diff (`ticket(implement): merge-join-streams-its-right-input`) before its handoff summary.

**Checked by reading and running the code, no finding.**

- *Algorithm correctness.* Built a throwaway differential probe — 14 input shapes × inner/left, plus semi/anti and an `order by` on a right-side column — each case asserted to plan as `MERGEJOIN` and compared against a reference cross-product computed in the test: empty either side, many-to-many runs on both sides, left-key gaps, right-key gaps, NULLs interleaved and NULLs only, duplicates on one side only, no overlap, and right keys entirely below the left ones. All agreed. The probe was then deleted — it duplicates what `83-merge-join.sqllogic` and `91-merge-join-edge-cases.sqllogic` already cover, and a differential test that has never caught anything is run time every later ticket pays.
- *Cardinality feedback.* The handoff flags that an abandoned right-side scan no longer enumerates its table. Confirmed this is a reduction in information, not a wrong recording: `emit/scan.ts` records an exact count only on natural exhaustion at a whole-table site and otherwise records a floor, so an early `return()` records `observeAtLeast`.
- *Left-side shadowing.* The right side needs a re-claim and the left does not, which the code did not say. The left input is never read ahead, so while a row is emitted the left scan's own context — which wins the shared attribute IDs — is parked on that very row. Added the one line stating why.
- *The unreachable `cmp < 0` branch in `rowsFor`*, which the handoff invited a reviewer to turn into an assertion. Left as a branch. The ascending-input premise is relied on in several places in this emitter (the discard of right rows below the left key, the run reuse, the `atEnd` break); an assertion at one of them would read as a guarantee the emitter does not give, and the premise is already stated in `RightRunCursor`'s docstring.
- *Direct `[Symbol.asyncIterator]()`* rather than the Hermes workaround `getAsyncIterator` (`runtime/utils.ts`). Not filed: the whole runtime reaches its row streams through `for await`, which performs the same lookup, so merge join is not newly exposed, and eight sibling sites in `runtime/emit` spell it the same way. A one-site change would suggest coverage that does not exist.
- *The implementer's tests.* Kept all four as written; none restates the implementation or verifies a mock, and each pins a distinct contract. Added none: the one defect class worth a test (the row-context re-claim) is already pinned by the existing sqllogic suites, verified above.

**Found and fixed in this pass.**

- **Both docs described a re-claim frequency the implementer had already disproved.** `docs/runtime.md` said merge join calls `reactivate()` "once per left row … one call covers the whole run because nothing between it and those yields pulls the right input again", and `docs/optimizer-joins.md` said "after each advance" — but the code calls it before every emitted row, and the handoff records that once-per-advance fails `07.5-window.sqllogic:1959`. Reproduced both halves: a bare `set` once per advance does fail that case, while the `delete` + `set` form the code's `NOTE:` proposes passes it. So the docs carried a rationale that is false, and would invite a future reader to make exactly the change that breaks. Corrected both, and tightened the `NOTE:` to say its cheaper alternative is the re-insert form specifically, not a bare `set`.
- **The mechanism was named wrong.** The site comment and the doc blamed `emit/sort.ts`'s `withRowContext` cycle. `withRowContext` has no callers anywhere in `src/` (already recorded in `docs/runtime.md`); the real cycle is `withAsyncRowContext`, which `emit/sort.ts:39` wraps around each source row's key extraction. Corrected both.
- **`rightSlot.reactivate()` on the post-row path ran for semi and anti joins, which set nothing.** `joinOutputRow` only touches the slot for LEFT's null padding; for semi and anti it returns the left row alone, so the call installed the slot — holding a stale right row, or no row at all — as the attribute-index winner for IDs the join exposes to nobody, at a cost of one index write per right column per output row. Guarded with `!isSemiOrAnti`, which restores the pre-change behaviour for those two types. Semi and anti merge joins re-verified against the reference probe.
- **`closeInput` was a private fifth spelling of one seam, and three of the others swallow silently against AGENTS.md.** Replaced it with `closeIterator(iter, label)` in `runtime/async-util.ts` and used it at the single-await cleanup sites: `merge-join.ts` (both inputs), `bloom-join.ts`, `eager-prefetch.ts`, `fanout-lookup-join.ts`, `asof-scan.ts`'s peekable wrapper, and `async-util.ts`'s own `merge()`. The three `catch {}` sites now log. The two fan-out shapes (`parallel-driver.ts`'s `closeBranch`, `fanout-lookup-join.ts`'s `liveIters` loop) collect promises rather than awaiting one and were left alone — the helper's never-rejecting promise composes with them, but converting them is a different change with a different blast radius.
- **`docs/progressive-optimizer.md` § 3.1 enumerated the early-`return()` causes as if the list were exhaustive** (a `LIMIT`, `Statement.get()`, an `EXISTS` short-circuit). A merge join abandoning a side is now a fourth, and the one a reader of that section would least expect, since no `LIMIT` is in sight. Added it with a link to the merge-join section.
- **A seventeen-line comment on one statement.** The re-claim site's rationale had grown past what belongs in a hot loop. Compressed to the non-obvious part plus a pointer to the doc section that now carries the mechanism.

**Tripwires parked, not filed.** None new. The one tripwire at the re-claim site — one index re-claim per emitted row, with the run-level alternative if merge join ever shows up in a profile — was written by the implement stage, and this pass corrected it rather than adding to it.

**Filed as tickets.** None, and that is a claim rather than an omission: everything found was resolved inline, no finding named a class-level invariant this pass could not simply establish (the one that did — a single cleanup seam for releasing an iterator — was established), and no latent defect survived the probe.

**Accepted tradeoffs.** None encountered at any site touched; no `NOTE: accepted tradeoff` sits at any of them.

# Validation

- `yarn workspace @quereus/quereus run lint` — clean (eslint + the `tsconfig.test.json` type pass), exit 0.
- `yarn workspace @quereus/quereus run typecheck` — exit 0.
- `yarn workspace @quereus/quereus run test` — 11314 passing, 23 pending, exit 0.
- `yarn workspace @quereus/quereus run test:context-strict` — 11317 passing, 20 pending, exit 0. Run because the change walks into the shadowing class that harness exists for.
- Store mode (`test:store`) not run: the change is in emitters, and `83-merge-join.sqllogic` is memory-only anyway because the store's cost model may validly prefer a hash join.

The planner was not touched, as the ticket scoped. Whether a merge join is the right plan for these shapes stays with `exact-row-counts-of-small-tables-are-recorded` and `monotonic-merge-join-prices-a-per-row-seek`.
