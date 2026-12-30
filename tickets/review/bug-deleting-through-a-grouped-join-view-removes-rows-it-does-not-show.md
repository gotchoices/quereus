---
description: A view that joins two tables and groups the result used to accept `delete from` and remove rows of groups the view does not show. Such writes are now refused, as they already were for a grouped view over one table.
architecture: docs/vu-operators.md
files:
  - packages/quereus/src/planner/mutation/multi-source.ts   # `rejectGroupedBody`, called from `analyzeJoinView`
  - packages/quereus/src/planner/mutation/cte-flatten.ts   # `assertInlinableInner`, `selectListHasAggregate`
  - packages/quereus/test/logic/93.2-view-mutation-pending.sqllogic
  - packages/quereus/test/logic/93.4-view-mutation.sqllogic
  - docs/vu-operators.md   # sections Window Functions and Aggregation
repro: shown by a run on v6.3.0; cause read in the source at v6.4.0
severity: corruption
likelihood: unusual
difficulty: easy
---

# What changed

- `analyzeJoinView` calls the new `rejectGroupedBody` right after the body is planned. It walks from the root to the first `JoinNode` and raises `unsupported-aggregate` if it meets an `AggregateNode`. Every write over a join goes through there: view, inline subquery, `with` member, join leg of a set operation. A window node is walked through, not refused.
- `assertInlinableInner` also refuses an intermediate `with` member whose select list calls an aggregate, using the existing `collectAggregateFunctionExprs`. `group by` and `having` were refused there already.
- `docs/vu-operators.md` states both rules.

No stored format and no query result changes.

# Tests added

`93.2-view-mutation-pending.sqllogic`:

- `delete`, `delete … where`, `update` and `insert` on a grouped join view are refused, and `view_info` says NO for all three.
- The same body as an inline subquery and as a `with` member is refused.
- Each spelling of grouping is refused: `group by` alone, `having` alone, a bare aggregate, an aggregate inside an expression, over a left join, below a window.
- Row counts are unchanged after all of the above, and separately for two tables without a foreign key.
- Flag-less `union all` with a grouped join leg: a delete reaching that leg is refused; a delete routed only to the plain leg works.
- A delete through a windowed join without grouping removes just the named row.

The row counts are checked once per group of refused statements, not after each one.

`93.4-view-mutation.sqllogic`: the `with` chain over a lone `count(*)` is refused and the table keeps its rows.

# Validation

All `packages/quereus` specs pass (run in parallel parts, `performance-sentinels.spec.ts` alone), as do its lint and the suites of all other packages against a fresh `tsc -b`. The bundled apps were not rebuilt. `yarn test:store` was not run.

The new tests were not run against the old code; the ticket records the original failure from a run on v6.3.0.

# Known gaps and observations

- For a set-operation leg the message names the internal view `__setop_left`, not the user's view. Other leg diagnostics already do this.
- With membership flags (`union exists left as inL …`), `delete … where inR` is refused when the left leg is grouped, because that delete fans out to every leg. An `update` that only sets the other leg's flag to false still works. Checked by hand, no test.
- `view_info` still says YES for `update` and `delete` on a set operation with a grouped leg of plain columns. The original ticket put this out of scope.
- `view_info` says NO for a delete through a windowed join, though the delete works. Neither `view_info` nor that delete path was changed here.
