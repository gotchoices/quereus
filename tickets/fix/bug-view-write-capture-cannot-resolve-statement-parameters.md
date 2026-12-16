---
description: An UPDATE through a view that writes more than one underlying table fails with "? isn't a parameter" when its WHERE clause or assigned value uses a bound parameter, though the same statement with literal values works. This also breaks a foreign-key cascade that changes the key of a one-to-one extension row through a lens, since the cascade issues its UPDATE with parameters.
architecture: docs/vu-operators.md#inner-join
files:
  - packages/quereus/src/planner/mutation/multi-source.ts  # buildMultiSourceKeyCapture (~2393, ~2469): idPredicate and srcN values built over analysis.joinScope; also ~2571, ~2598, ~2675
  - packages/quereus/src/planner/mutation/decomposition.ts  # buildDecompositionKeyCapture (~1555 predicate, ~1563 anchor key, ~1575 captured values) built over shape.bodyScope
  - packages/quereus/src/planner/mutation/set-op.ts  # ~813 and ~1897: the same "{ ...ctx, scope: <body scope> }" pattern; not reproduced
  - packages/quereus/src/planner/mutation/backward-body.ts  # analyzeBodyLineage (~237): bodyScope = ctx.outputScopes.get(bodySource)
  - packages/quereus/src/planner/building/select.ts  # ~481: a FROM table's scope is new RegisteredScope(EmptyScope.instance), so a body scope has no parent chain to the statement's ParameterScope
  - packages/quereus/src/runtime/foreign-key-actions.ts  # issueLensFkAction (~919): the lens FK action runs a parameterized UPDATE, which is how the Lamina case reaches this
repro: verified on 6.3.0 (Quereus alone for the join view; through Lamina for the lens extension), 2026-12-16
---

Filed from the lamina board (lamina ticket `bug-on-update-cascade-into-an-extension-table-through-a-lens-fails`, 2026-12-16).

## What goes wrong

Some view writes take an **up-front capture**: before any per-table write runs, the planner materializes each affected view row's identity (and any per-row values the writes will read back) into the internal `__vmupd_keys` relation. Two such paths are described in the docs:

- a join view whose UPDATE assigns columns of both sides (or a lenient DELETE fanned out to both sides): `buildMultiSourceKeyCapture`, [vu-operators.md § Inner Join](../../docs/vu-operators.md#inner-join);
- a lens decomposition UPDATE whose value must be captured, including the re-derived shared key of a `row-derived` surrogate: `buildDecompositionKeyCapture`, [lens-default-mapper.md § Captured values](../../docs/lens-default-mapper.md#captured-values) and § Re-deriving a surrogate shared key.

Both build the capture's filter (the user's WHERE, lowered to base terms) and its value columns (lowered SET values) as plan nodes over the **already-planned body's own scope** (`analysis.joinScope`, `shape.bodyScope`). That scope is built from the body's FROM tables, and each FROM table's scope is rooted at `EmptyScope` (`building/select.ts` ~481), not at the writing statement's scope. So the statement's `ParameterScope` is not on the chain, and any `?` or `:name` in the lowered WHERE or captured value fails `resolveParameter` with `? isn't a parameter` (`planner/resolve.ts:82`). The same statement with literals plans and runs.

## Reproduction (Quereus alone, memory tables, 6.3.0)

```sql
create table a (id integer primary key, x text);
create table b (id integer primary key, y text);
create view v as select a.id as id, a.x as x, b.y as y from a join b on a.id = b.id;
insert into a values (1, 'x1');
insert into b values (1, 'y1');
```

| Statement (params bound through `db.exec(sql, params)`) | Result |
| --- | --- |
| `update v set x = 'X', y = 'Y' where id = ?` with `[1]` | `QuereusError: ? isn't a parameter`, thrown from `buildMultiSourceKeyCapture` (multi-source.ts:2393) |
| `update v set x = ?, y = ? where id = 1` with `['P', 'Q']` | works (these values are not captured; they are lowered into each side's UPDATE, which plans in the statement's scope) |

## Reproduction (through Lamina, lens over a one-to-one extension table)

Lamina declares `SharedKey.derivation: 'row-derived'` for an extension table (`user_profile(user_id primary key references users(id), bio)`), so changing `user_id` through the lens re-derives the shared key and takes the decomposition capture. Measured on 6.3.0:

| Statement through the lens | Result |
| --- | --- |
| `update app.user_profile set user_id = 2 where user_id = 1` | works, row moves to user 2 |
| `… set user_id = 2 where user_id = ?` / `… set user_id = ? where user_id = 1` / both as `?` / `where user_id = :k` | `? isn't a parameter` (`:k isn't a parameter`), from `buildDecompositionKeyCapture` (decomposition.ts:1555 for a parameter in WHERE; the captured-value build for a parameter in SET) |
| `update app.user_profile set bio = 'x' where user_id = ?` | works (no capture) |
| `update app.users set id = 5 where id = 1` with `user_profile.user_id … references users(id) on update cascade` declared in the logical schema, `pragma foreign_keys = true` | `? isn't a parameter`: `issueLensFkAction` runs the cascade as a parameterized `update … set user_id = ? where user_id = ?` against the logical child |

The last row is how Lamina met it: a declared `on update cascade` into an extension table cannot run at all through a lens. A cascade into an ordinary child (no capture) works.

## Expected

A bound parameter resolves wherever the statement's own WHERE / SET text is planned, including inside an up-front capture: both join-view statements above update the row, every lens statement above moves the profile to its new key, and the cascade commits with the profile reading `user_id = 5`.

## Likely fix (for the planner to confirm)

Build the capture's predicate and value expressions over a scope that puts the body scope first and the statement's scope behind it, the way `building/select.ts` ~824 layers a join's scopes over `parentContext.scope` (`new ShadowScope([bodyScope, ctx.scope])` or the equivalent), rather than over the body scope alone. Body columns must still win over any same-named outer symbol. Every `{ ...ctx, scope: <body scope> }` site listed under `files:` has the same shape; the set-op ones (~813, ~1897) were not reproduced and may or may not carry user expressions.

One test per path is enough: the join-view statement above, and a decomposition capture with a parameter in its WHERE (a memory-table lens with a `row-derived` shared key, or any captured value such as `set c = b + 1 where k = ?`).
