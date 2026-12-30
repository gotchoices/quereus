---
description: A view that joins two tables and groups the result used to accept `delete from` and remove rows of groups the view does not show. Such writes are now refused, as they already were for a grouped view over one table.
architecture: docs/vu-operators.md
files:
  - packages/quereus/src/planner/mutation/multi-source.ts   # `rejectGroupedBody`, called from `analyzeJoinView`
  - packages/quereus/src/planner/mutation/cte-flatten.ts   # `assertInlinableInner`, `selectListHasAggregate`
  - packages/quereus/test/logic/93.2-view-mutation-pending.sqllogic
  - packages/quereus/test/logic/93.4-view-mutation.sqllogic
  - docs/vu-operators.md   # sections Window Functions and Aggregation
---

# What changed

- Every write through a join body that groups (`group by`, `having` alone, or an aggregate call alone) is refused with `unsupported-aggregate`. The check is `rejectGroupedBody`, on the planned body, and covers views, inline subqueries, `with` members and join legs of a set operation.
- An intermediate `with` member whose select list calls an aggregate is refused too. Merging it into its consumer used to drop the aggregate and widen the delete to every base row.
- No stored format and no query result changes.

# Known limits, unchanged by this ticket

- For a set-operation leg the message names the internal view `__setop_left`, as other leg diagnostics do.
- `view_info` says YES for `update` and `delete` on a set operation with a grouped leg of plain columns, and NO for a delete through a windowed join that in fact works.

## Review findings

**Checked by running, beyond the implementer's tests** (scratch spec, removed; table contents compared after each statement):

- Refused with nothing removed: a view over the grouped view, grouped derived tables nested in a subquery, a grouped subquery or grouped view as a join source, `distinct` over a join, a grouped left join under `update`, `returning`, a grouped join as an intermediate `with` member, and an aggregate only in `order by`.
- Not refused by mistake: a join view with an aggregate inside a `where … in`, an `exists` or a scalar subquery, and a `with` member with an aggregate in a scalar subquery or used as a window function. The right rows were changed.
- With both guards switched off, the new tests in 93.2 and 93.4 fail; with them back, they pass. The implementer had not run this.

**Fixed here (minor):** `docs/vu-operators.md`, Window Functions. It said the other columns of a windowed body can be updated; over a join they all report as read-only. It said a delete through a windowed join removes the rows the predicate names; that holds only when the predicate does not use the window column.

**Filed (1):** `backlog/bug-a-window-function-outside-the-select-list-fails-with-an-internal-error`. A window call outside the select list fails with `No emitter registered for WindowFunctionCall`, also in plain queries and in a valid `order by`. Older than this ticket; nothing is written.

**Tripwires:** none. The guard has no condition under which it later becomes wrong: it stops at the join, and join sources that are not base tables are refused separately.

**Tests:** none added or cut. Each refused spelling reaches the guard by a different construction, and no defect was found in the guard.

**Code quality, cleanup, types, performance:** no findings. The walk covers the few nodes above the join once per planned write, holds no resources, and reuses the existing aggregate finder.

**Validation:** `yarn lint` clean; `packages/quereus` tests: 11691 passing, 23 pending, 0 failing. Only documentation and tickets changed after that run. Other packages' suites and `yarn test:store` were not run in this review.
