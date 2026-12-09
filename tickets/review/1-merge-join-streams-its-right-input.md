description: A merge join used to read its whole right-hand table into memory before looking at a single row of the left one. It now reads the two sides side by side and stops as soon as either one runs out, so a join whose left side is empty reads nothing from the right table.
architecture: docs/optimizer-joins.md#merge-join
files:
  - packages/quereus/src/runtime/emit/merge-join.ts   # the whole change: new `RightRunCursor`, `hasNullKey`, `closeInput`, rewritten `run`
  - packages/quereus/test/runtime/merge-join-streaming.spec.ts   # new; the four read-count cases
  - docs/optimizer-joins.md   # § Merge Join: Algorithm / Memory / Stops when either input ends / Row-context re-claim bullets
  - docs/runtime.md   # § "Invariant: source-attr contexts and child pulls" — merge-join.ts added as a `reactivate()` site
  - packages/quereus/test/logic/83-merge-join.sqllogic   # unchanged; semantics guard
  - packages/quereus/test/logic/91-merge-join-edge-cases.sqllogic   # unchanged; the edge-case guard that caught the row-context defect below
----

# What landed

`emitMergeJoin`'s generator no longer collects the right input into an array before reading the left. It drives both inputs with explicit iterators and buffers only the current run of equal right-hand keys.

**`RightRunCursor`** (new, module scope in `merge-join.ts`) owns the right iterator and three pieces of state: `run` (the right rows whose key equals the key it is parked on), `pending` (one lookahead row, already read but belonging to a later key), and `drained`. Its `rowsFor(leftRow)` returns the rows matching a left key: it reuses `run` when the left key repeats, keeps `run` buffered when the left key is *below* it, and otherwise clears `run` and pulls — skipping NULL-key right rows, discarding rows below the left key, collecting equal ones, and stopping at the first row above the left key, which it holds in `pending`. Nothing is read until the first `rowsFor`, which is what makes an empty left side free.

**Early stop in the other direction.** `atEnd` (drained, no pending, empty run) means no later left key can match. INNER and SEMI break out of the left loop on it; LEFT and ANTI keep draining, because their unmatched rows are output.

**Both iterators are closed** in the `finally` via `closeInput`, which logs rather than propagates — it runs while an error may already be unwinding, and the other input still has to be closed. Both are acquired *inside* the `try` so a throw from one still closes the other.

## The part that was not in the plan — read this first

The implement ticket's design was complete as written, and it produced wrong rows. Streaming the right input leaves the right subtree's own scan **open** while the join emits, and the scan's row context wins the attribute index for the attribute IDs it shares with the join's right-row slot (`RowContextMap.attributeIndex` is last-`set`-wins, and `slot.set(row)` does not re-claim it). The old code was accidentally immune: it drained the right side first, so the scan's context was already deleted by the time any row was emitted.

Symptom: `91-merge-join-edge-cases.sqllogic:97` returned the *lookahead* row's columns — `(1,10)` paired with `w='t'` from `(1,30)` — whenever a `Project` sat directly above the join.

Fix: `rightSlot.reactivate()` before the residual evaluation and the yield, and again for the LEFT null padding. This is the documented *child-shadows-operator* resolution (`docs/runtime.md` § "Invariant: source-attr contexts and child pulls"), the same tool `emit/asof-scan.ts` uses.

**It has to be per row, not once per advance**, and the reason is worth a reviewer's attention: `07.5-window.sqllogic:1959` still failed with a once-per-advance re-claim. A consumer that reads a right-side column in an `ORDER BY` (`emit/sort.ts`'s `withRowContext` cycle) installs and drops its own context around each row, and `RowContextMap.delete` rebuilds the affected attribute IDs *in insertion order* — handing them back to the scan, which was inserted after the join's slot. Only re-claiming before each yield survives that. A `NOTE:` at the site records the cheaper alternative (re-insert once per advance with delete+set, as `promote()` does in `emit/window.ts`) and the condition for reaching for it.

While looking at this I checked whether `asof-scan.ts` has the same latent defect. It does not: it emits at most one row per left row and re-claims before every yield, so it never relies on winning the index across a consumer's context cycle. No ticket filed.

# Measured

Fixture, with `pragma cardinality_feedback = false` and `pragma auto_analyze = false`; `big` holds ids 1..2000; both sides are primary-key index scans, so the plan is `MERGEJOIN` over two `INDEX SCAN`s in every row below. Counts are `row_trace()` rows per operation.

| shape | result rows | before | after |
| --- | --- | --- | --- |
| `small` empty, inner | 0 | `IndexScan(big)` = 2000 | 0 |
| `small` = 1,2,3, inner | 3 | `IndexScan(big)` = 2000 | 4 |
| `small` = 1..5, `big` = 1 row, inner | 1 | `IndexScan(small)` = 5 | 2 |
| `small` = 1..5, `big` = 1 row, **left** | 5 | `IndexScan(small)` = 5 | 5 (unchanged, deliberately) |

The "before" column for the first two rows is the implement ticket's verified measurement; the third row's before-value is the full left scan the old code necessarily performed. The 4 is keys 1–3 plus the one lookahead row that ends the last run. Memory is now the largest run of equal right-hand keys instead of the whole right input — asserted by no test (no seam measures it); it follows from `RightRunCursor` holding only `run` + `pending`.

# Tests

`packages/quereus/test/runtime/merge-join-streaming.spec.ts` (new, 4 cases). Each asserts the **plan** is a merge join over the two index scans before asserting any count, so a plan change fails loudly instead of passing vacuously, and each also asserts the result rows so "read nothing" cannot pass by returning nothing.

- *reads nothing from the right input when the left input is empty* — the ticket's headline case: `IndexScan(big)` = 0 over a 2000-row table.
- *reads the right input only as far as the last left key* — `IndexScan(big)` = 4 for three left keys; this case is also what proves the `IndexScan(big)` label is real, so the 0 above is not a misspelling passing vacuously.
- *stops pulling the left input once the right input is exhausted, for an inner join* — `IndexScan(small)` = 2 of 5, the reverse-direction early break.
- *keeps draining the left input for a left join* — `IndexScan(small)` = 5 and five rows out, the contrast that keeps the early break honest about its type gate.

No new semantics tests: `83-merge-join.sqllogic` and `91-merge-join-edge-cases.sqllogic` already cover self-joins, residual conditions, NULL keys on both sides, many-to-many runs, empty sides, multi-column keys and DESC/mixed-direction keys, and they are the guard this rewrite was checked against. 91 is what caught the row-context defect.

# Validation run

- `yarn workspace @quereus/quereus run test` — 11314 passing, 23 pending, exit 0.
- `yarn workspace @quereus/quereus run test:context-strict` — 11317 passing, 20 pending, exit 0. Run deliberately, not by the ticket's instruction: it is the harness built for the shadowing class this change walked into.
- `yarn workspace @quereus/quereus run lint` — clean (eslint + the `tsconfig.test.json` type pass).
- Store mode (`test:store`) not run; the change is in an emitter, and `83-merge-join.sqllogic` is memory-only anyway because the store's cost model may validly prefer a hash join.

# What a reviewer should push on

- **The per-row `reactivate()`** is the one judgment call. It is correct and matches the documented idiom, but it costs one attribute-index re-claim per emitted row where the old code cost none (the old code's much larger cost was the full right-side drain). The `NOTE:` at the site names the cheaper alternative; nothing was profiled, and no magnitude is claimed.
- **The `cmp < 0` branch in `rowsFor`** ("left key below the buffered run → no match, keep the run") is unreachable while the premise holds that the left input is ascending. It is kept so the comparison is total, as the implement ticket specified. A reviewer who prefers an assertion there over a silent branch has a case.
- **NULL right keys are skipped during run collection, not treated as end-of-run.** The old code's advance loop skipped them and its run loop ended on them; this is now one consistent rule. It cannot change an answer for an input sorted ASC (NULLs sort to one end), which is the emitter's standing premise — but it is a behaviour change on malformed input.
- **Cardinality feedback.** A right-side scan abandoned early no longer enumerates its table, so feedback records a lower bound where a full merge used to record an exact count (`docs/progressive-optimizer.md` § 3.1). No suite failure surfaced from this, including under the two full runs above, but it is a real reduction in what some statements teach the planner, and it is now stated in `docs/optimizer-joins.md`.
- **`closeInput` logs and swallows.** `emit/bloom-join.ts` swallows silently at the same seam; this logs, per AGENTS.md. A reviewer may want the two seams spelled the same way.
- The planner was not touched, as the ticket scoped. Whether a merge join is the right plan for these shapes stays with `exact-row-counts-of-small-tables-are-recorded` and `monotonic-merge-join-prices-a-per-row-seek`.
