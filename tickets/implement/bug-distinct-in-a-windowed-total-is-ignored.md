---
description: `count(distinct x) over (…)` counts repeated values too, and `sum` and `avg` add them again. There is no error. The grouped form is right.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/window-functions.md
files:
  - packages/quereus/src/runtime/emit/window.ts   # `computeAggregateFunction` (536) and its call (268)
  - packages/quereus/src/runtime/emit/aggregate-setup.ts   # `argComparator` (49), used by the grouped form
  - packages/quereus/src/planner/rules/window/rule-monotonic-window.ts   # 231: already leaves DISTINCT to the buffered path
  - docs/window-functions.md, docs/functions.md, docs/sql-functions.md
repro: read in the source at v6.4.0. Nothing was run.
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

```sql
create table orders (id integer primary key, customer integer, amount integer);
insert into orders values (1, 1, 5), (2, 1, 5), (3, 1, 7);
select count(distinct amount) over (partition by customer) as c,
       sum(distinct amount) over (partition by customer) as s,
       avg(distinct amount) over (partition by customer) as a
from orders;
```

| | c | s | a |
|---|---|---|---|
| today | 3 | 17 | 5.67 |
| expected | 2 | 12 | 6 |

`count(distinct amount) over (order by id)` gives 1, 2, 3 and should give 1, 1, 2. `min` and `max` are right either way.

# Why

The parser and the builder record the word (`WindowFunctionCallNode.isDistinct`). `computeAggregateFunction` walks the rows of a frame and never gets it.

# Direction

- Export `argComparator` from `aggregate-setup.ts`: the comparison the grouped form uses for one argument (declared type and collation).
- `emitWindow` builds one comparator for each function with DISTINCT, once per emit, and passes it down.
- `computeAggregateFunction` keeps a `createValueSet` for each frame. A value that is in it already is skipped before `step` and before the row count goes up.

The streaming path does not change. It does not take a call with DISTINCT.

# Edge cases

- **Frames.** The set is new for each row's frame, so a value counts again once its earlier copy has left a sliding frame.
- **NULL.** The aggregates skip it as before. A frame with only NULL, and an empty one, give 0 for `count` and NULL for `sum`.
- **Equality.** With `collate nocase`, `'a'` and `'A'` are one value. The durations `'PT1H'` and `'PT60M'` are one value. Blobs compare by content.
- `count(x)` and `count(distinct x)` can share one window.
- `lag(distinct x)`, `row_number(distinct …)` and the like are still accepted and DISTINCT still has no effect there. Refusing them would make queries fail that run today. That needs its own decision.

# Formats

Nothing in the stored layout changes. The result of a query does. Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line. Numbers that an `insert … select` stored stay as they are.

# Tests

- `test/logic/07.5-window.sqllogic`: the query above (fails today); whole partition, running, sliding, only NULL, empty frame; collation, duration and blob arguments.
- `test/window-aggregate-equivalence.spec.ts`: a property test that compares every windowed aggregate with DISTINCT with the grouped one over the same frame.
- The three documents say what DISTINCT does in a window.

# Not verified

- The time for a large partition. The buffered path already walks each frame from its start for each row; the set adds one lookup per step.
