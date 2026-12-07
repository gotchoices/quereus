description: A query with a lateral table function after a left join failed every time it ran; the fix for a sibling bug already corrected it, and a test now covers it.
architecture: docs/optimizer-joins.md
files: packages/quereus/test/logic/03.5.1-lateral-tvf-correlated-subquery-argument.sqllogic
review: skip
repro: verified
----

# A lateral table function after an outer join failed when run — fixed by a sibling ticket

Reported from SiteCAD (its ticket `quereus-a-filter-on-a-view-over-a-union-reads-every-row`, arm 2). The query failed with `rightCallback(...) is not a function or its return value is not async iterable`.

## Cause and fix

The cause was the same as in `bug-correlated-subquery-in-lateral-tvf-argument-loses-row-context`. When the table function's argument contained a scalar subquery, the function's relational sub-program returned a Promise instead of rows. The left join changed only the shape of the plan and did not cause the error. The fix landed in commit `f9585e3f8`: the relational wrap in `emitCall` (`src/runtime/emitters.ts`), and `TableFunctionCallNode.withChildren` now keeps its attribute ids. This ticket needed no engine code change.

## Test added

One query in `packages/quereus/test/logic/03.5.1-lateral-tvf-correlated-subquery-argument.sqllogic`: a `left join` followed by `cross join lateral json_each(...)`, where the argument's subquery reads a column from the null-padded side of the join (`i.prototype_id`). Rows with no match reach the argument as nulls and fall back to `'[0]'`. Expected result: `[{"id":1,"value":0},{"id":2,"value":50},{"id":3,"value":0}]`. That file already covered the inline left-join shape. This query adds the case where the argument depends on the outer-joined side.

## Validation

- `yarn workspace @quereus/quereus test`: 11258 passing, 23 pending, 0 failing (2026-12-07).
- `yarn workspace @quereus/quereus test --grep "03.5.1"`: passes.
- During the fix stage, these were checked by hand against current `main` and all returned correct rows: the reported view read whole and filtered by `id = 1`, a plain-column argument (`json_each(coalesce(e.p, '[]'))`) after the left join, and the null-padded-side argument now in the test file.

## Gaps

None known. The store-backed run (`yarn test:store`) was not run. Nothing in this ticket is specific to storage.
