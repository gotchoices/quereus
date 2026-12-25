# Statement authorization

> **Stability: Beta** — see [Stability Tiers](stability.md#tiers).

A statement prepared with an **authorizer** reaches only what the authorizer allows. The host passes it to `Database.prepare`, and the planner asks it about every statement kind, relation and function the statement reaches, by name, as it resolves each one:

```ts
const stmt = db.prepare(sql, undefined, {
	authorizer: (request) => request.action === 'statement'
		? ['select', 'insert', 'update', 'delete'].includes(request.statement)
		: request.action === 'function' ? allowedFunctions.has(request.name)
		: request.origin === 'schema' || exposed.has(`${request.schema}.${request.name}`),
});
```

It exists for a host that runs SQL written by code it does not fully trust (a plugin, a sandboxed script, an extension supplied by someone else) against a database that also holds data that code must not see. A refusal fails the statement with `AuthorizationError` (`StatusCode.AUTH`), whose `request` names what was refused. Nothing has run by then: the statement is refused while it plans.

## What is asked

| `action` | Asked when | Fields |
| --- | --- | --- |
| `statement` | each top-level statement of a prepared batch is planned | `statement`: the AST kind (`select`, `insert`, `createTable`, `pragma`, `begin`, …) |
| `read` | a table, view or maintained table is named in a `from`, a subquery, a view body, a CTE body, or as a write's target | `schema`, `name`, `origin` |
| `insert` / `update` / `delete` | a table or view is the target of a write, including one inside a data-modifying CTE and the base writes a view write-through lowers to | `schema`, `name`, `origin` |
| `function` | a scalar, aggregate, window or table-valued function is called | `name` (lower case), `numArgs`, `origin` |

- **A view does not widen what a statement reaches.** Reading a view asks about the view, then about every table and function its body names, as the body plans.
- **A write also asks to read its target,** because the write plans a reference to the table.
- **`origin: 'schema'`** marks what a table's own definition reads or calls when the statement writes: a column `default`, a generated column, a `check`, a foreign-key probe of the parent table. The statement did not name it. An authorizer that exposes some tables usually allows these, so a write to an exposed table still has its constraints checked.
- **Functions are allowed by name.** A function can read the catalog or run SQL of its own (`schema()`, `table_info()`, `explain()`), and what it does inside is not asked about.

**The invariant.** Every place the planner resolves a relation or function by name asks the authorizer first: the table and function resolvers (`resolveTableSchema`, `resolveFunctionSchema`, `planner/building/schema-resolution.ts`), the view lookup in `from` (`planner/building/select.ts`), the three DML target lookups, the window-function lookup (`planner/building/expression.ts`), and each top-level statement (`buildBlock`). A new place that resolves a name must ask too, or a statement reaches it unasked. `test/authorization.spec.ts` tries each route.

## When it is asked

The authorizer is the statement's for its whole life, and it is asked on every plan build of that statement: on first use, and again after a schema change invalidates the plan. It must answer the same question the same way, and must not run SQL on the database being planned. A statement prepared without one is planned exactly as before.

Only the statement it was passed to is limited. `Database.exec`, `eval` and `get`, other statements, and the engine's own internal statements (foreign-key actions, materialized-view maintenance, assertions) are not.

## Current limitations

- **Names are visible through errors.** A refused name and a missing name fail differently, and a table named where a column is expected fails with a different message than an unknown column, so a statement can learn which relations exist. It cannot read them.
- **No per-column decision.** A `read` is of a whole relation.

### Rejected alternatives

- **A second database whose catalog holds only the allowed tables.** Over a storage module with its own transaction coordination, two databases on the same tables coordinate twice. The authorizer limits one statement on the one database instead.
- **Checking a statement's change and write scopes before running it.** Those analyses describe what a statement depends on for watchers and replay; a route they do not model would pass unasked. Asking at name resolution covers every route by construction.
