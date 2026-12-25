---
description: A windowed total such as `count(*) over ()` or `sum(x) over (partition by g)` takes four times as long when a group doubles in size, 5.8 seconds for 8,000 rows. Nothing else in the same thread runs meanwhile. The results are right.
prereq: bug-distinct-in-a-windowed-total-is-ignored
architecture: docs/window-functions.md
files:
  - packages/quereus/src/runtime/emit/window.ts   # `computeAggregateFunction` (536-574), `processPartition` (218-304), `precomputeRankings` (369-405), `getFrameBounds` (585-680), `findFirstPeer` and `findLastPeer` (683-710)
  - packages/quereus/src/schema/window-function.ts   # the contract of `final`
  - packages/quereus/test/window-aggregate-equivalence.spec.ts
  - packages/quereus/test/window-buffered-aggregate-cost.spec.ts   # new
  - docs/window-functions.md   # § Efficient Execution (300-305), and the registration example (475)
repro: measured on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: performance
likelihood: common
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

`select count(*) over () from orders`, on a memory table:

| Rows | 1,000 | 2,000 | 4,000 | 8,000 |
|---|---|---|---|---|
| Time | 114 ms | 362 ms | 1.2 s | 5.8 s |

The time grows with the square of the largest group. It is the same for `sum`, `avg`, `min` and `max`, for `partition by` with one large group, and for a running total over a column whose order the source does not already have. On 1,000 rows, `sum(f(v)) over ()` calls `f` 1,000,000 times.

# Why

When the rows do not arrive in the order of the window, the engine collects them and works out the frame of each row.

- `computeAggregateFunction` starts from nothing for each row. It reads the whole frame again and evaluates the argument again for each row in it.
- `findLastPeer` walks from the current row to its last tied row, for each row. A large group of ties is therefore quadratic too, and `last_value` with it. `findFirstPeer` is the same for `first_value` over a frame that starts at the current row.

# Expected

A frame that covers the whole group, or that starts at its beginning, costs one pass over the group.

# Direction

**Carry the total from one row to the next.** For each group and function, `processPartition` keeps what the previous row had: the bounds of its frame, the accumulator, the number of rows and the final value. For the next row:

- the same start and the same end: the value is the previous one;
- the same start and a later end: step in the new rows only;
- anything else: start over from the first row of the frame.

The rule compares the bounds and names no kind of frame, so it covers every frame that starts at `unbounded preceding`. The rows are added in the same order as today, so REAL totals keep their last digit.

**Evaluate the argument once for each row.** Keep the value the first time a frame reads the row. This is needed only when the start of the frame can move; otherwise no row is read twice, and nothing has to be kept.

**Find the tied rows once.** `precomputeRankings` finds each group of ties already. Let it record the first and last index, and read them in `getFrameBounds` and in the offset helpers. `findFirstPeer` and `findLastPeer` go.

**DISTINCT.** `bug-distinct-in-a-windowed-total-is-ignored` gives each frame a set of the values it has seen. That set belongs to what is carried, and starts over when the frame does. That ticket goes first, because it changes results and this one does not.

**The contract.** `final` must not change the accumulator, and its result must not change when later rows are added. The streaming path depends on this already and every built-in keeps it. Write it at `final` in `window-function.ts` and in the example in the document.

# What else changes

- An argument that is not deterministic is evaluated once for each row, as in the streaming path. `sum(random()) over ()` gives every row the same total. Today each row has its own.
- No results change otherwise, and no storage or message format. `BUILTIN_SEMANTICS_EDITION` does not rise: the rows are added in the same order, so the totals are the same to the last digit.

# Not covered

- **Frames whose start moves** (`3 preceding and current row`, `current row and unbounded following`) are still added up for each row. The second is still quadratic. Taking rows out again would change the last digits of REAL totals.
- `range between 5 preceding and …` still looks for each bound from one end of the group for each row, one number comparison a step.
- Both get a NOTE in the source.
- `feat-window-streaming-partitioned` (backlog) lets more windows run without collecting the rows. It helps memory, and only with a fitting index. After this ticket the collected form of `partition by g order by k` is no longer quadratic, so that ticket is about memory alone.

# Tests

- `window-buffered-aggregate-cost.spec.ts`, by counting and not by time. A function that counts its calls: at most once for each row over 200 rows, for the whole group, a running total, a frame that ends before or after the current row, and two whose start moves. Each value is checked. Two groups do not share a total. A collation that counts its comparisons: a group of 200 ties needs a small multiple of 200.
- Empty frames: `rows between unbounded preceding and 5 preceding` gives NULL for `sum` and 0 for `count` on the first five rows, and is right after them.
- `window-aggregate-equivalence.spec.ts`: a running and a sliding frame that are collected (order by an expression, `id + 0`), against the grouped aggregate.
- `count(distinct x) over (partition by g order by k)`: the values carry over inside a group and start over in the next.

# Not verified

- The gain was not measured.
