---
description: Updates and deletes through a view that joins several tables used to fail with "? isn't a parameter" when the statement used a bound parameter in its filter or returned columns; they now work like the same statement with literal values.
architecture: docs/vu-operators.md#inner-join
files:
  - packages/quereus/src/planner/mutation/backward-body.ts
  - packages/quereus/src/planner/mutation/multi-source.ts
  - packages/quereus/src/planner/mutation/decomposition.ts
  - packages/quereus/test/logic/93.4-view-mutation.sqllogic
  - packages/quereus/test/lens-put-fanout.spec.ts
  - docs/vu-operators.md
  - docs/lens-default-mapper.md
  - docs/runtime.md
---

## What shipped

A write through a multi-table view plans the view body once, then builds the up-front capture of affected rows (`__vmupd_keys`) and the RETURNING projection over it. Those contain text from the user's statement but were resolved only in the body's FROM scope, which cannot see the statement's bound parameters.

`bodyThenStatementScope(ctx, source)` in `backward-body.ts` layers the body's columns first and the writing statement's scope second. The two places that capture the scope (`analyzeBodyLineage`'s `bodyScope`, `analyzeJoinView`'s `joinScope`) use it, and every consumer reads one of those. Set-operation views already chained to the statement scope.

Implement commit: `ticket(implement): bug-view-write-capture-cannot-resolve-statement-parameters`.

## Review findings

**Checked by reading:** the implement diff; every use of `joinScope` and `bodyScope`; `ShadowScope`, `ParameterScope` and `GlobalScope`; all planner reads of `outputScopes`, to look for a third site with the same fault (none); docs that describe FROM-source scopes. Positional `?` binding does not depend on the order in which expressions are planned, because the parser stamps each `?` with its text position.

**Checked by running** (throwaway script, memory tables, removed afterwards), all correct:
- DELETE with a parameter in WHERE and RETURNING; a named parameter used in SET, WHERE and RETURNING at once.
- Left-join view UPDATE and DELETE, including a null-extended row.
- Parameters inside a WHERE subquery, a SET subquery and a `with` clause; an inline-subquery target and a CTE-name target; a write nested in a FROM clause with a further parameter outside it.

**The implementer's open question — can a name that should be unknown now resolve through the fallback?** Not found. Unknown names, table names, function names, hidden base columns (`w`, `b.w`) and an enclosing query's columns, tried in WHERE and RETURNING through an inner-join view and a left-join view, are all still rejected by the view-column check, as they are for a single-table view. An unknown name inside a subquery still reports "Column not found".

**Fixed in this pass (minor):**
- A comment in `buildMultiSourceKeyCapture` still said the predicate resolves in exactly the scope the body used. Corrected.
- `docs/runtime.md` (Scope resolution) states the rule this bug broke and lists the places that apply it; the view-write path was missing from that list. Added.

**Tests:** both of the implementer's tests kept; each reproduces the bug on a separate path. None added: the extra cases above read the same two scopes.

**Major findings, tickets filed, tripwires:** none. The change is one small helper at the only two capture points, and it adds no conditional cost worth recording.

**Not run:** `yarn test:store` (planning-only change), the lens `on update cascade` end to end (it issues the same statement shape the lens test runs), and other workspaces' suites, which the implementer ran and which only comment and doc edits have followed.

**Validation:** `@quereus/quereus` tests: 11455 passing, 23 pending. Lint, including the test type-check, is clean. Lint was re-run after the comment edit.
