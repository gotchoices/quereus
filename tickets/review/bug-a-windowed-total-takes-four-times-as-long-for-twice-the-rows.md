---
description: A windowed total such as `count(*) over ()` or `sum(x) over (partition by g)` took four times as long when a group doubled in size. It now reads each group once, so the time grows with the number of rows. The results are the same.
architecture: docs/window-functions.md
files:
  - packages/quereus/src/runtime/emit/window.ts   # `CarriedAggregate`, `computeAggregateFunction`, `aggregateArgument`, `FrameSource`, `getFrameBounds`, `precomputeRankings`
  - packages/quereus/src/schema/window-function.ts   # the contract of `final`
  - packages/quereus/src/func/builtins/builtin-window-functions.ts   # one comment
  - packages/quereus/test/window-buffered-aggregate-cost.spec.ts   # new
  - packages/quereus/test/window-aggregate-equivalence.spec.ts
  - docs/window-functions.md   # § Efficient Execution, § DISTINCT in a windowed aggregate, § Extensibility
repro: verified
severity: performance
likelihood: common
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What changed

All of it is in the path that collects the rows before computing (`processPartition` in `window.ts`). The streaming path is untouched.

- **The total is carried from row to row.** For each group and aggregate, `CarriedAggregate` holds the previous frame's bounds, accumulator, row count, DISTINCT set and final value. The same bounds repeat the value; the same start with a later end steps in only the new rows; anything else starts over. An empty frame gives the result over no rows and leaves the carried total alone, so a later frame can still extend it.
- **The argument is evaluated at most once per row.** Values are kept only when the frame's start can move.
- **Tied rows are found once.** `precomputeRankings` records the first and last index of each group of ties. `findFirstPeer` and `findLastPeer` are gone.
- `FrameSource` bundles what `getFrameBounds` and the two RANGE offset helpers need, replacing five or six positional parameters.
- The contract of `final` (must not change the accumulator; its result must not change when later rows are added) is written at the schema and in the document's registration example.

# Behaviour change

An aggregate argument that is not deterministic is evaluated once per row: `sum(random()) over ()` gives every row the same total. Before, each row had its own. The document says so. `BUILTIN_SEMANTICS_EDITION` is not raised: rows are added in the same order.

# Measured

In-memory table, after the change, one run each:

| Rows | 1,000 | 2,000 | 4,000 | 8,000 |
|---|---|---|---|---|
| `count(*) over ()` | 31 ms | 32 ms | 42 ms | 36 ms |
| `sum(x) over (order by id + 0)` | 20 ms | 34 ms | 54 ms | 48 ms |
| `sum(x) over (order by x)`, 7 distinct values | 12 ms | 31 ms | 47 ms | 45 ms |

The "before" figures (114 ms to 5.8 s for the first line) are the ticket's, from another machine or version; the old code was not timed again here.

# Tests

- `window-buffered-aggregate-cost.spec.ts` (new), over 200 rows, by counting calls:
  - eight frames (whole table, whole group, running, running per group, ending 5 rows before and 5 after the current row, and two whose start moves): the argument is evaluated at most once per row, and every value equals a sum computed in the test. The per-group cases show that groups do not share a total, and the frame ending 5 rows before gives NULL for `sum` where it is empty.
  - `count` gives 0 over the empty frames before a growing frame begins.
  - `count(distinct v)` carries its values inside a group and starts over in the next.
  - a group of 200 ties needs at most 800 collation comparisons, for `count`, `last_value`, and `first_value` over a frame starting at the current row.
- `window-aggregate-equivalence.spec.ts`: a running and a sliding frame that are collected (`order by id + 0`), compared with the grouped aggregate, with and without DISTINCT. The suite's timeout is now 30 s, because its two property tests take about 4 s each.

# Known limits

- A frame whose start moves is still added up for each row; `current row and unbounded following` is still quadratic. `NOTE:` at `computeAggregateFunction`.
- A RANGE frame with a numeric offset still looks for each bound from one end of the group. `NOTE:` at `rangeOffsetStart`.
- `final` is a contract, not checked: a registered window function whose `final` changes its accumulator would now give wrong running totals in this path too. All built-in ones were read and keep it.

# Validation

Every package's tests pass (`@quereus/quereus`: 11,792 passing, 23 pending, run as three parallel parts; the others through `yarn workspaces foreach`), and so do the `scripts` tests. `@quereus/quereus` build, lint and test type check are clean. The two window specs and the window logic files also pass in the four strict modes (fork, context, repr, columns). The store-mode run was not done, because the change does not touch storage.
