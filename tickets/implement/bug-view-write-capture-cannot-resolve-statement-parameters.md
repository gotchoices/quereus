---
description: An update or delete through a view that joins several tables fails with "? isn't a parameter" as soon as the statement uses a bound parameter in its filter or returned columns, though the same statement with literal values works. The same fault stops a foreign-key cascade from changing the key of a one-to-one extension row.
architecture: docs/vu-operators.md#inner-join
files:
  - packages/quereus/src/planner/mutation/backward-body.ts  # analyzeBodyLineage (~237): bodyScope; field doc ~99
  - packages/quereus/src/planner/mutation/multi-source.ts  # analyzeJoinView (~1192): joinScope; field doc ~290; resolveSourceTableRef (~1309) probes through it
  - packages/quereus/src/planner/scopes/shadow.ts  # ShadowScope: ordered, first match wins
  - packages/quereus/test/logic/93.4-view-mutation.sqllogic  # join-view test
  - packages/quereus/test/lens-put-fanout.spec.ts  # "UPDATE moves a row to a re-derived surrogate" (~3719): decomposition test
  - docs/vu-operators.md
  - docs/lens-default-mapper.md
difficulty: easy
repro: verified
---

## Cause

A write through a multi-table view plans the view body once, then builds extra expressions over the planned body: the up-front capture of affected rows (`__vmupd_keys`), and the RETURNING projection. Those expressions contain text from the user's statement (WHERE, SET values, RETURNING), but they are resolved in the body's own FROM scope alone. A FROM source's scope is deliberately rooted at `EmptyScope` (`registerColumnScope`, `building/select.ts` ~477), and each consumer is expected to layer the enclosing query's scope behind it. `buildSelectStmt` and `buildJoin` do that; the view-write code does not. The statement's `ParameterScope` is therefore unreachable, and `resolveParameter` throws.

## Extent (measured at 8f2e8360a, memory tables)

Wider than originally reported. For an inner-join or left-join view, **every** UPDATE or DELETE with a parameter in its WHERE fails, including an UPDATE of a single side (every such write takes the capture). A parameter in RETURNING fails too, for UPDATE and DELETE, and so does a parameter inside a WHERE subquery. Inline-subquery and CTE-name targets over a join fail the same way. For a decomposition, a parameter fails wherever a value is captured (`set c = b + ?`, `set c = b + 1 where id = ?`, a shared-key re-derivation, and the lens `on update cascade` that issues one).

Set-operation views are **not** affected and need no change: both of their scopes are built as `new RegisteredScope(ctx.scope)` (`set-op.ts` ~556, ~1764, ~1843), so they already chain to the statement. Parameterized membership, flag-less and join-leg writes all work.

## Fix

Layer the scope where it is captured, not at each `{ ...ctx, scope: … }` use. There are exactly two capture points, `analyzeBodyLineage`'s `bodyScope` and `analyzeJoinView`'s `joinScope`, and every failing site reads one of them. A shared helper exported from `backward-body.ts`:

```ts
export function bodyThenStatementScope(ctx: PlanningContext, source: RelationalPlanNode): Scope | undefined {
	const own = ctx.outputScopes.get(source);
	return own && new ShadowScope([own, ctx.scope]);
}
```

Body columns come first, so they win over a same-named outer symbol. The `undefined` result must survive, because both callers raise a diagnostic on it. `ctx` is the writing statement's context, not the `bodyPlanningContext` one.

This was prototyped and then reverted. With it, every case above succeeded with correct base-table contents, including `update x.users set id = ? where id = ?` cascading into a `row-derived` extension row. The test type-check was clean, and these passed: `lens-put-fanout`, `lens-enforcement`, `lens-foundation`, `view-mutation-substrate`, `view-cte-isolation`, `view-home-schema`, and the logic files matching view/lens/mutation/returning. The full suite was not run against it.

The schema-authored captured value (`buildDecompositionKeyCapture`, `cv.schemaName` set) uses the same scope. It needs the statement scope too, because the user's assigned value is substituted into the anchor key's default expression (`set user_id = ?`).

## Tests

Two, one per path:

- Join view, in `93.4-view-mutation.sqllogic`. `-- params:` binds only on a block ending in `→`, so use an UPDATE with RETURNING; a single statement such as `update v set x = y || ?, y = ? where id = ? returning id, x || ? as z` covers the WHERE, a captured value and RETURNING. Follow it with a read of both base tables.
- Decomposition, in `lens-put-fanout.spec.ts`, using the existing `setupRowDerivedKey` fixture: `update x.RdProfile set userId = ? where userId = ?` moves the row and its `bio` to the new key.

The cascade needs no test of its own: it issues exactly the second statement.

## TODO

- Add `bodyThenStatementScope` to `backward-body.ts` with a short doc comment, and use it for `bodyScope` and `joinScope`.
- Update the comments that describe those scopes as exactly `ctx.outputScopes.get(…)` / "the exact scope `buildSelectStmt` resolved the body against": the `bodyScope` and `joinScope` field docs, and the comment above the `joinScope` assignment in `analyzeJoinView`.
- Add the two tests; confirm each fails without the fix.
- Add one sentence each to docs/vu-operators.md § Inner Join and docs/lens-default-mapper.md § Captured values: the capture resolves names against the body's columns first, then the writing statement's scope, so bound parameters work in it.
- Run `yarn test` and `yarn workspace @quereus/quereus run lint`.
