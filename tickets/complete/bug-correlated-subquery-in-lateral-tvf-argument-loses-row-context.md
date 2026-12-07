description: A lateral table function whose argument contains a subquery that reads the outer row (for example `json_each((select ... where s.id = e.id))`) failed at run time. Two defects were fixed, with a reproduction test, and reviewed.
architecture: docs/runtime.md#key-points-for-emitter-authors
files: packages/quereus/src/runtime/emitters.ts, packages/quereus/src/runtime/async-util.ts, packages/quereus/src/planner/nodes/table-function-call.ts, packages/quereus/test/logic/03.5.1-lateral-tvf-correlated-subquery-argument.sqllogic, docs/runtime.md
repro: verified
----

# Correlated subquery in a lateral table function's argument

Reported from SiteCAD. `select e.id, d.value from Entity e cross join lateral json_each((select s.parameters from Solid s where s.entity_id = e.id)) d` failed with `rightCallback(...) is not a function or its return value is not async iterable` (and, with two subqueries, `No row context found for column id`).

## What changed (`ticket(implement): bug-correlated-subquery-in-lateral-tvf-argument-loses-row-context`)

**Defect 1: a relational sub-program could return `Promise<AsyncIterable>`.** When any instruction in a sub-program returns a Promise (here the scalar subquery operand), `Scheduler.run` finishes on its async loop and returns a Promise. Consumers of relational callbacks (`emitLoopJoin`, cache, recursive CTE, …) `for await` the result directly. `emitCall` now takes a `relational` flag (set by `emitCallFromPlan` from `isRelationalNode(plan)`). With the flag set, the callback runs the program eagerly as before and wraps a Promise result in `flattenPromisedIterable` (`runtime/async-util.ts`). Scalar callbacks are unchanged. `emitCall` also now builds its callback once per emit site instead of once per invocation; nothing depends on callback identity.

**Defect 2: `TableFunctionCallNode.withChildren` re-minted output attribute ids.** Any operand rewrite gave the node fresh ids and orphaned column references above it, which breaks OPT-012 in `docs/invariants.md`. `withChildren` now passes the existing attributes (new trailing constructor parameter) and the cost override, which it was also dropping.

**Docs:** `docs/runtime.md` § Key Points for Emitter Authors states that a relational callback always returns an `AsyncIterable`.

**Test:** `test/logic/03.5.1-lateral-tvf-correlated-subquery-argument.sqllogic`. It covers one subquery, a subquery with an inner join under `join lateral … on 1`, a view with two subqueries (read whole and filtered), and the left-join shape from `bug-lateral-tvf-after-outer-join-fails`.

## Review findings

- **Diff read first, then the handoff.** Covered `emitters.ts`, `async-util.ts`, `table-function-call.ts`, the sqllogic file and the `runtime.md` paragraph.
- **Correctness of the relational wrap.** Checked every `emitCallFromPlan` caller (55 sites in 28 emitters). The main risk: a relational-typed node whose program settles to something that is not rows. `sequence.ts` and `view-mutation.ts` await a callback result and then branch on `isAsyncIterable`, so wrapping a non-row value would turn it into a `not iterable` error. Statically, `SinkNode` is scalar and `BlockNode` is void, so neither is wrapped. To confirm at run time, I temporarily added a log to `flattenPromisedIterable` and ran the full quereus suite: the wrapper ran 13 times and every settled value was an `AsyncIterable`. I then removed the probe. No change was needed. The implementer's gap 2 (no runtime check that the settled value is iterable) is therefore closed by evidence. An explicit check would only replace the engine's own `TypeError: … is not iterable` with a different message, so I did not add one.
- **Eager start / row context timing.** The program still starts at call time while the caller's row slots are set. After the first await, the remaining instructions continue in later microtasks. That is safe because loop-join consumers drain the inner side before they advance the outer row. Scalar correlated subqueries already rely on the same ordering. No change.
- **Unhandled rejection when a wrapped result is never iterated** (implementer's gap 1). This is conditional, because every consumer iterates immediately: cache, join, recursive CTE, sequence, view-mutation and limit-choice were all checked. Parked as a `NOTE:` tripwire in `runRelationalProgram` (`src/runtime/emitters.ts`).
- **Callback identity change.** The `Scheduler` instance was already shared per emit site, so returning one closure instead of a fresh arrow per invocation changes neither concurrency nor state. No change.
- **`withChildren` fix.** `estimatedCost` is the node's own cost, not the subtree total (`plan-node.ts`), so passing it through is correct. The only other constructor site (`planner/building/table-function.ts`) does not pass attributes, so new nodes still mint fresh ids. Other nodes' `withChildren` (109 sites) were not audited individually. That class is covered by `tickets/backlog/debt-plan-validator-fails-across-suite.md`, and no new ticket was filed.
- **Tests.** The implementer says the sqllogic file fails with either fix disabled. I re-ran that check for defect 2: with `withChildren` reverted, the file fails with `No row context found for column value`, and the code was then restored. The five queries in the file are cheap, and each covers a distinct shape, including the sibling ticket's. No tests were cut or added.
- **Docs.** The `runtime.md` paragraph and the `emitCallFromPlan` doc comment match the code. `docs/invariants.md` OPT-012 needs no change.
- **Hygiene / types.** The new functions are small and single-purpose. There is one documented cast, which the suite probe above confirmed is safe, and no `any`.
- **Validation.** `yarn workspace @quereus/quereus test`: 11258 passing, 23 pending (run with the temporary probe, which only logged). `yarn workspace @quereus/quereus run lint`: exit 0. The only change made in review is a comment. Other workspaces are untouched by this diff; the implementer ran `yarn test` across them and it was green. `yarn test:store` was not run.
- **Follow-ups (already on the board, nothing new filed).** `tickets/fix/bug-lateral-tvf-after-outer-join-fails.md` should now only need its view-based repro confirmed. `tickets/backlog/bug-json-each-of-null-yields-a-row.md` tracks the `json_each(null)` difference from SQLite.
