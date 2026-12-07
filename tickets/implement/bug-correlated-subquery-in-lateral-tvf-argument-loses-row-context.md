description: A lateral table function whose argument contains a subquery that reads the outer row (for example `json_each((select ... where s.id = e.id))`) fails at run time. Two separate defects combine; fix both so the query returns one row per element.
architecture: docs/runtime.md#key-points-for-emitter-authors
files: packages/quereus/src/runtime/emitters.ts (`emitCall`, `emitCallFromPlan`), packages/quereus/src/runtime/async-util.ts (new helper), packages/quereus/src/planner/nodes/table-function-call.ts (constructor, `withChildren`), packages/quereus/src/runtime/emit/join.ts (consumer; no change expected), packages/quereus/test/logic/03.5-tvf.sqllogic (or a new 03.5.x file), docs/runtime.md
repro: verified
----

# A correlated subquery in a lateral table function's argument fails at run time

Reported from SiteCAD (its ticket `quereus-a-filter-on-a-view-over-a-union-reads-every-row`, arm 3). Reproduced on main after v6.0.0.

## Reproduction (verified)

```sql
create table Entity (id integer primary key);
create table Instance (entity_id integer primary key, prototype_id integer);
create table Solid (entity_id integer primary key, parameters text);
insert into Entity values (1),(2),(3);
insert into Solid values (1, '[10,11]'), (5, '[50]');
insert into Instance values (2, 5);

select e.id, d.value from Entity e
cross join lateral json_each((select s.parameters from Solid s where s.entity_id = e.id)) d;
```

Every shape with a scalar subquery in the function's argument fails, with or without `coalesce`, with one or two subqueries, with or without a join inside the subquery, inside or outside a view, and with `join lateral ... on 1` as well as `cross join lateral`. A plain expression argument (`json_each('[' || e.id || ']')`) and an uncorrelated subquery argument (`json_each((select '[1]'))`) work.

Observed errors: `Execution error: rightCallback(...) is not a function or its return value is not async iterable`. When the argument has two subqueries (the reported view), a second error, `No row context found for column id`, escapes as an unhandled rejection from the abandoned subquery — that is the message in the original report. It is a consequence of defect 1, not a separate cause.

## Defect 1 — a relational sub-program can hand back a Promise instead of rows

`emitLoopJoin` (`runtime/emit/join.ts`) receives its right side from `emitCallFromPlan(plan.right)` and does `for await (const rightRow of rightCallback(rctx))`. The callback is `emitCall`'s `(innerCtx) => program.run(innerCtx)`, and `Scheduler.run` returns whatever the program's last instruction returns — but when any instruction in the program returns a Promise (here the scalar-subquery operand of the table function), the scheduler switches to `runAsyncLoop`, an `async` method, so the whole result becomes `Promise<AsyncIterable<Row>>`. `for await` over a Promise throws "is not async iterable". The join's `finally` then closes its left row slot while the subquery is still running, which is where the "No row context found for column id" rejection comes from.

The same assumption (a relational callback returns an `AsyncIterable` directly) is made by every consumer of a relational `emitCallFromPlan`: `emit/cache.ts`, `emit/recursive-cte.ts`, `emit/fanout-lookup-join.ts`, `emit/limit-choice.ts`, `emit/eager-prefetch.ts`, `emit/async-gather.ts` and others. So fix it once, at the single front door, not in the join.

**Fix:** in `emitCallFromPlan`, when the plan is relational (`isRelationalNode(plan)` from `planner/nodes/plan-node.ts`), make the callback always return an `AsyncIterable`: run the program as now; if the result is a `Promise`, return an async generator that awaits it and `yield*`s the rows. Put the wrapper in `runtime/async-util.ts` (for example `flattenPromisedIterable<T>(p: Promise<AsyncIterable<T>>): AsyncIterable<T>`), and give `emitCall` a way to apply it (a flag, or a second small function) rather than reaching into `call.programs[0]` from outside. Scalar plans keep returning `MaybePromise<SqlValue>` unchanged — their consumers already branch on `instanceof Promise`.

Keep the program run eager (at callback time, as today), not deferred into the generator body: the sync fast path must stay allocation-free, and consumers always iterate the returned value immediately, while the outer row's slot is still set.

A prototype of exactly this (wrapping only when `isRelationalNode(plan)` and the result is a Promise) together with defect 2's fix made every shape above return correct rows, and `packages/quereus/test/logic.spec.ts` (all 400 sqllogic files) plus `test/optimizer/attribute-id-stability.spec.ts` passed (402 passing). The full `yarn test` was not run to completion. The prototype was reverted; nothing is in the tree.

## Defect 2 — `TableFunctionCallNode.withChildren` mints new attribute ids

With defect 1 fixed, the query then fails with `No row context found for column value`. The projection above the join reads `d.value` as attribute #24, but the table function emits its rows under attributes #47–#54. `TableFunctionCallNode` (`planner/nodes/table-function-call.ts`) creates its attributes lazily with `PlanNode.nextAttrId()` in a `Cached`, and `withChildren` builds a fresh node through the same constructor, so any rewrite of an operand (here an optimizer rule rewriting the scalar subquery) re-mints every output id and orphans every column reference above. This breaks invariant OPT-012 (`docs/invariants.md` — "`withChildren` preserves attribute IDs"). A plain-expression operand is never rewritten, which is why only subquery arguments hit it.

**Fix:** add an optional trailing constructor parameter carrying attributes to reuse, and have `withChildren` pass `this.getAttributes()`. While there, `withChildren` also drops `estimatedCostOverride` (passes nothing, so the cost resets to 1); thread it through too.

A sweep of `planner/nodes/*.ts` for nodes that mint ids with `nextAttrId()` and rebuild in `withChildren`: every other node with children already preserves its ids. `AnalyzePlanNode` and `PragmaPlanNode` re-mint, but they have no children and are statement roots, so no rewrite reaches them.

The class-level guard for this kind of defect is the plan validator (`validate_plan`), which would report "ColumnReference refers to unknown attribute ID" here but is not run by the suite; this instance has been added as evidence to `tickets/backlog/debt-plan-validator-fails-across-suite.md`.

## Related

- `tickets/fix/bug-lateral-tvf-after-outer-join-fails.md` reports the same `rightCallback(...)` error for `Entity e left join Instance i ... cross join lateral json_each(coalesce((select ... e.id), '[]'))`. The prototype fixed that repro too (result `[{"id":1,"value":10},{"id":1,"value":11}]`), so it is very likely this defect; that ticket now has this one as `prereq:` and only needs confirming once this lands. Including its shape in the sqllogic case below lets it close quickly.
- Unrelated deviation found while testing: `json_each(null)` yields one row (type `'null'`) where SQLite yields none. Filed as `tickets/backlog/bug-json-each-of-null-yields-a-row.md`. Expected outputs below avoid depending on it except where noted.

## Expected results (from the prototype, with the data above)

- `select e.id, d.value from Entity e cross join lateral json_each(coalesce((select s.parameters from Solid s where s.entity_id = e.id), (select s.parameters from Instance i join Solid s on s.entity_id = i.prototype_id where i.entity_id = e.id), '[]')) d order by e.id, d.value` → `[{"id":1,"value":10},{"id":1,"value":11},{"id":2,"value":50}]`
- one subquery with `coalesce(..., '[]')` → `[{"id":1,"value":10},{"id":1,"value":11}]`
- only the joined subquery with `coalesce(..., '[]')` → `[{"id":2,"value":50}]`
- the reported view `V` (as in the original ticket): `select * from V order by id, value` → same as the first bullet; `select * from V where id = 2` → `[{"id":2,"value":50}]`
- the left-join shape from the sibling ticket → `[{"id":1,"value":10},{"id":1,"value":11}]`
- a bare subquery argument without `coalesce` currently returns rows with `value` null for entities 2 and 3 because of the `json_each(null)` deviation — leave that shape out of the test, or wrap it in `coalesce`.

## TODO

- Add the relational-callback normalization in `runtime/emitters.ts` (`emitCallFromPlan` / `emitCall`) with the helper in `runtime/async-util.ts`; typed, no `any`.
- Preserve attribute ids (and the cost override) in `TableFunctionCallNode.withChildren`.
- Add a sqllogic case (append to `test/logic/03.5-tvf.sqllogic` or a new `03.5.x` file) with the shapes listed under *Expected results*, including the view and the left-join shape. This is the reproduction test; no separate spec is needed.
- Update `docs/runtime.md` (Key Points for Emitter Authors / pitfalls): a relational sub-program from `emitCallFromPlan` always returns an `AsyncIterable`, even when an instruction inside it is async; consumers may `for await` it directly.
- Run `yarn test` (and `yarn lint` for the quereus package) and confirm green.
