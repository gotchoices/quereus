---
description: Updates and deletes through a view that joins several tables used to fail with "? isn't a parameter" when the statement used a bound parameter in its filter or returned columns; they now work like the same statement with literal values.
architecture: docs/vu-operators.md#inner-join
files:
  - packages/quereus/src/planner/mutation/backward-body.ts  # bodyThenStatementScope; analyzeBodyLineage's bodyScope
  - packages/quereus/src/planner/mutation/multi-source.ts  # analyzeJoinView's joinScope
  - packages/quereus/src/planner/mutation/decomposition.ts  # field doc only
  - packages/quereus/test/logic/93.4-view-mutation.sqllogic  # last block
  - packages/quereus/test/lens-put-fanout.spec.ts  # "moves the row when the new and old keys are bound parameters"
  - docs/vu-operators.md
  - docs/lens-default-mapper.md
difficulty: easy
repro: verified
---

## What was wrong

A write through a multi-table view plans the view body once, then builds more expressions over it: the up-front capture of affected rows (`__vmupd_keys`) and the RETURNING projection. Those contain text from the user's statement, but were resolved in the body's FROM scope alone, which is rooted at `EmptyScope`. The statement's `ParameterScope` was unreachable.

## What changed

`bodyThenStatementScope(ctx, source)` in `backward-body.ts` returns a `ShadowScope` over the source's column scope and then `ctx.scope`, or `undefined` when the source has no registered scope (both callers raise a diagnostic on that). The two places that capture the scope, `bodyScope` in `analyzeBodyLineage` and `joinScope` in `analyzeJoinView`, use it; every consumer reads one of those. Set-operation views already chained to the statement scope and are untouched.

Comments describing those scopes, and one sentence in each of the two docs, were updated to match.

## Tests

- `93.4-view-mutation.sqllogic`, last block: `update jpv set x = y || ?, y = ? where id = ? returning id, x || ? as z` over an inner-join view, then a read of both base tables. Covers a parameter in the WHERE, in a captured cross-table value, in a plain SET value and in RETURNING.
- `lens-put-fanout.spec.ts`: `update x.RdProfile set userId = ? where userId = ?` moves a row and its `bio` to the re-derived key. This is also the statement a lens `on update cascade` issues.

Both failed with "? isn't a parameter" before the fix and pass after it.

## Validation

Every workspace's `test` script passes on the memory backend (`@quereus/quereus`: 11455 passing, 23 pending), as does `yarn test:scripts`. `yarn workspace @quereus/quereus run lint` is clean. After those runs only a comment in `decomposition.ts` changed; the test type-check was re-run and is clean.

## For the reviewer

- The fallback makes everything in the statement's scope visible to these expressions, not only parameters. Body columns win on a name clash. Worth checking: whether a name that should be rejected as unknown can now resolve to something in `ctx.scope`. View-column checks (`assertTopLevelViewColumns`, `raiseUnknownViewColumn`) run on the user's text separately; I did not probe this with a dedicated case.
- Not covered by a committed test: DELETE with a parameter, left-join views, a parameter inside a WHERE subquery, inline-subquery and CTE-name targets, and the cascade itself. The fix stage exercised these against a prototype of the same change; I did not re-run them. They all read the same two scopes.
- `yarn test:store` was not run; the change is in planning only.
