---
description: `count(distinct x) over (…)` counted repeated values too, and `sum` and `avg` added them again, with no error. Windowed totals now read each value once, as the grouped form does.
architecture: docs/window-functions.md
files:
  - packages/quereus/src/runtime/emit/window.ts   # `distinctComparators` in `emitWindow`; `seen` in `computeAggregateFunction`
  - packages/quereus/src/runtime/emit/aggregate-setup.ts   # `argComparator`, now exported
  - packages/quereus/src/schema/derivation-stamp.ts   # history line only
  - packages/quereus/test/logic/07.5-window.sqllogic   # last section
  - packages/quereus/test/window-aggregate-equivalence.spec.ts
  - docs/window-functions.md, docs/functions.md, docs/sql-functions.md
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What changed

- `emitWindow` builds one comparator, once per emit, for each aggregate called with DISTINCT. It is the one the grouped form uses (declared type and collation of the argument).
- `computeAggregateFunction` keeps a new `createValueSet` for each row's frame and skips a value already in it, before `step` and before the row count goes up.
- The streaming path is unchanged. `rule-monotonic-window` declines every call with DISTINCT.
- `BUILTIN_SEMANTICS_EDITION` stays at 2: it is 1 at tag v6.4.0, so an earlier change already raised it for the coming release. This ticket's name is added to that history line.

# Tests

- `07.5-window.sqllogic`, last section: the ticket's query, with `count(x)` in the same window and a partition of only NULLs; running; sliding, where a value counts again after its earlier copy left; an empty frame; equality for nocase text, plain text, timespan and blob.
- `window-aggregate-equivalence.spec.ts`, `DISTINCT matches the grouped DISTINCT aggregate over the same frame`: property test over every registered aggregate and the four frames of that file, with values drawn from a pool of at most four so that frames hold repeats. The comparison loop is now a helper that this test and the existing one share.

Both fail with the skip disabled (`c` 3, `s` 17, `a` 5.67) and pass with it.

# Validation

`@quereus/quereus`: full test run 11,692 passing, 23 pending; lint and typecheck clean. The store-mode run and the other packages' tests were not run.

# Known gaps

- `row_number(distinct …)`, `lag(distinct x)`, `first_value(distinct x)` and the like still accept DISTINCT and ignore it. Left so on purpose: refusing would break queries that run today. `docs/window-functions.md` says it. No ticket is filed for that decision.
- The time for a large partition was not measured. `bug-a-windowed-total-takes-four-times-as-long-for-twice-the-rows` depends on this ticket and carries the set from row to row.
- In an untyped column an integer and an equal REAL past 2^53 are one value. The first one read is kept, so whether `sum(distinct …)` returns an integer or a REAL can depend on row order. The grouped form does the same.
