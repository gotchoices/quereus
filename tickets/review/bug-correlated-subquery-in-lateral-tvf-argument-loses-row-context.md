description: A lateral table function whose argument contains a subquery that reads the outer row (for example `json_each((select ... where s.id = e.id))`) failed at run time. Two defects were fixed; review the fix and its reproduction test.
architecture: docs/runtime.md#key-points-for-emitter-authors
files: packages/quereus/src/runtime/emitters.ts, packages/quereus/src/runtime/async-util.ts, packages/quereus/src/planner/nodes/table-function-call.ts, packages/quereus/test/logic/03.5.1-lateral-tvf-correlated-subquery-argument.sqllogic, docs/runtime.md
repro: verified
----

# Review: correlated subquery in a lateral table function's argument

Reported from SiteCAD. `select e.id, d.value from Entity e cross join lateral json_each((select s.parameters from Solid s where s.entity_id = e.id)) d` failed with `rightCallback(...) is not a function or its return value is not async iterable` (and, with two subqueries, an unhandled `No row context found for column id`).

## What changed

**Defect 1 — a relational sub-program could return `Promise<AsyncIterable>`.** When any instruction in a sub-program returns a Promise (here the scalar subquery operand), `Scheduler.run` finishes on its async loop and returns a Promise; every consumer of a relational `emitCallFromPlan` callback (`emitLoopJoin`, cache, recursive CTE, fanout lookup join, …) does `for await` on the result directly.

- `runtime/async-util.ts`: new `flattenPromisedIterable(pending)` — an async generator that awaits the promise and `yield*`s its rows.
- `runtime/emitters.ts`: `emitCall(root, relational = false)`; when `relational`, the callback is `runRelationalProgram`, which runs the program eagerly (as before) and wraps the result only when it is a Promise. `emitCallFromPlan` passes `isRelationalNode(plan)`. Scalar callbacks are unchanged (`MaybePromise<SqlValue>`).
- Side change: `emitCall` now builds its callback once per emit site and returns the same closure on every `run`, instead of a fresh arrow per invocation. The existing doc comment on `emitCallFromPlan` already recorded that nothing keys on callback identity (the fused path relies on the same thing); the comment was updated to say both paths now behave alike.

**Defect 2 — `TableFunctionCallNode.withChildren` re-minted output attribute ids.** Any operand rewrite (an optimizer rule rewriting the subquery) gave the node fresh ids, orphaning column references above it (`No row context found for column value`), contrary to OPT-012 in `docs/invariants.md`.

- `planner/nodes/table-function-call.ts`: new trailing constructor parameter `predefinedAttributes`; `withChildren` passes `this.getAttributes()` and `this.estimatedCost` (the cost override was also being dropped).

**Docs:** `docs/runtime.md` § Key Points for Emitter Authors gains a paragraph: a relational callback always returns an `AsyncIterable`, even when an instruction inside is async.

## Test added

- `test/logic/03.5.1-lateral-tvf-correlated-subquery-argument.sqllogic` — the reproduction. Shapes: one correlated subquery in `coalesce(..., '[]')`; a subquery with a join inside under `join lateral ... on 1`; a view with two correlated subqueries (`select *` and `where id = 2`); and the left-join shape from `tickets/fix/bug-lateral-tvf-after-outer-join-fails.md`. Verified it fails with each fix disabled on its own: with only defect 2 fixed it fails with the `rightCallback(...)` error; with only defect 1 fixed it fails with `No row context found for column value`.

## Validation

- `yarn test` (all workspaces): green — quereus 11258 passing / 23 pending, all other workspaces passing.
- `yarn workspace @quereus/quereus run lint` (eslint + test-file type check): exit 0.
- `yarn test:store` was not run.

## Known gaps / things to look at

- If a consumer calls a relational callback and then abandons the returned generator without ever calling `next()`, and the underlying promise rejects, the rejection is unhandled (the generator body that would await it never runs). Before this change such a promise was equally unhandled (the `for await` threw on it). Every current consumer iterates immediately, so this was not guarded; a reviewer may want a `NOTE:` or a guard.
- `runRelationalProgram` casts the settled value to `Promise<AsyncIterable<Row>>` on the strength of the plan being relational; there is no runtime check that the settled value is iterable.
- The sibling ticket `bug-lateral-tvf-after-outer-join-fails` (in `fix/`) lists this one as `prereq:`; its repro shape is now covered by the new sqllogic file and passes, so that ticket should only need confirming.
- `json_each(null)` yielding a row (SQLite yields none) is tracked separately in `tickets/backlog/bug-json-each-of-null-yields-a-row.md`; the test avoids it by wrapping arguments in `coalesce(..., '[]')`.
- The class-level guard (running the plan validator across the suite) is tracked in `tickets/backlog/debt-plan-validator-fails-across-suite.md`, not addressed here.
