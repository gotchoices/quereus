description: A query with a lateral table function after a left join failed every time it ran; the fix for a sibling bug already corrected it, and a test now covers it. What is left is a full test run to confirm.
architecture: docs/optimizer-joins.md
files: packages/quereus/test/logic/03.5.1-lateral-tvf-correlated-subquery-argument.sqllogic
review: skip
repro: verified
----

# A lateral table function after an outer join failed when run — already fixed

Reported from SiteCAD (its ticket `quereus-a-filter-on-a-view-over-a-union-reads-every-row`, arm 2). The error was `rightCallback(...) is not a function or its return value is not async iterable`.

## Findings (fix stage, 2026-12-07)

The cause was the same as in `bug-correlated-subquery-in-lateral-tvf-argument-loses-row-context` (now complete): the scalar subquery in the table function's argument made its relational sub-program return a Promise instead of rows. The left join only changed the plan shape; it was not the cause. That fix (`emitCall`'s relational wrap in `src/runtime/emitters.ts`, plus `TableFunctionCallNode.withChildren` keeping its attribute ids) landed in commit `f9585e3f8`.

On current `main` (quereus rebuilt), all of these return the correct rows:

- the ticket's exact view, read whole and filtered by `id = 1`: `[{"id":1,"value":10},{"id":1,"value":11}]`
- a plain-column argument (`json_each(coalesce(e.p, '[]'))`) after the left join
- an argument whose subquery reads the left join's null-padded side (`i.prototype_id`)

The prereq's sqllogic file already had the inline left-join shape. During this stage I added one case to it: the argument reads the outer-joined side, and unmatched rows reach the argument as nulls (`→ [{"id":1,"value":0},{"id":2,"value":50},{"id":3,"value":0}]`). `yarn workspace @quereus/quereus test --grep "03.5.1"` passes.

No engine code change is needed.

## TODO

- Run `yarn workspace @quereus/quereus test` and confirm it is green. The only change is the one added query in `03.5.1-lateral-tvf-correlated-subquery-argument.sqllogic`.
- Move the ticket to `complete/`.
