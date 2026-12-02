description: A column's type now records two things separately: whether a read can yield empty values, and whether the schema declares the column never empty. A column declared never empty on storage that does not check its old rows reads as "declared, not verified", and that state survives when the column is passed through a query unchanged.
prereq: declared-vs-verified-outer-join-reference-keeps-not-null, filter-narrows-is-not-null-column-type
architecture: docs/types-inference.md#declared-and-verified-nullability
files:
  - packages/quereus/src/common/datatype.ts (`ScalarType.declaredNotNull`; `NullabilityState`, `declaresNotNull`, `isUnverifiedNotNull`, `nullSupplied`, `withNullability`, `withoutDeclaredNotNull`, `mergeNullability`)
  - packages/quereus/src/planner/type-utils.ts (`tableColumnReadType`, the only place the state is created)
  - packages/quereus/src/planner/nodes/join-utils.ts (`nullSuppliedColumn`)
  - packages/quereus/src/planner/nodes/fanout-lookup-join-node.ts, async-gather-node.ts, set-operation-node.ts, values-node.ts, subquery.ts, scalar.ts, function.ts, window-function.ts
  - packages/quereus/src/planner/building/function-call.ts, src/func/registration.ts
  - packages/quereus/src/planner/rules/join/rule-fanout-lookup-join.ts, rules/subquery/rule-scalar-agg-decorrelation.ts, scopes/null-supplying.ts
  - packages/quereus/eslint.config.mjs (the `no-restricted-syntax` guard)
  - packages/quereus/test/declared-nullability.spec.ts, test/alter-add-column-delegate.spec.ts
  - docs/types-inference.md, docs/types.md, docs/usage-types.md, docs/module-capabilities.md
----
First step of "keep declared apart from verified" (requested from Lamina's board; direction decided by Nathan Allan, 2026-12-01). Follow-ups: `declared-vs-verified-shape-checks-compare-declarations`, `declared-vs-verified-lens-prover-reads-column-state`, `declared-vs-verified-expressions-carry-declared-nullability`.

## What landed

`ScalarType` keeps `nullable: boolean` (a read may yield NULL; every planner conclusion reads only this) and gains optional `declaredNotNull?: boolean`, meaningful only with `nullable: true`:

| State | `nullable` | `declaredNotNull` |
| --- | --- | --- |
| declared and verified | `false` | ignored |
| declared, unverified | `true` | `true` |
| nullable | `true` | absent |

- Helpers in `common/datatype.ts`; `tableColumnReadType` is the only source of the state.
- Null supply (outer-join padded side, `NullSupplyingScope`, fan-out and zip branches, scalar subqueries that may find no row, scalar-agg decorrelation) calls `nullSupplied`, which drops the mark.
- Merges (set operations, VALUES, async-gather union-all and zip keys) use `mergeNullability`: declared only when every input declares it.
- Function types cannot create the state (added in review): registered return types and relation columns (`normalizeScalarType`) and scalar/aggregate `inferReturnType` results go through `withoutDeclaredNotNull`.
- An eslint `no-restricted-syntax` guard refuses spreading a type while setting `nullable` to anything but `false`, outside `common/datatype.ts`.
- Rule documented in `docs/types-inference.md § Declared and verified nullability`; the register entry is parked in `tickets/blocked/invariant-register-outgrows-word-cap.md` for lack of room.

## Review findings

Read `ticket(implement): declared-vs-verified-third-nullability-state` diff first, then the handoff.

**Checked, no problem found**
- `withNullability` / `mergeNullability` / `nullSupplied` truth tables: same-object returns are correct, a stale mark beside `nullable: false` is left alone (ignored by definition), the mark is replaced, never merged.
- Every converted site in the diff (joins, fan-out node and rule, async gather, set operation, VALUES, scalar subquery, decorrelation, `NullSupplyingScope`, `WriteCoercionNode`). `SetOperationNode.resolvedDataType` spreads the base type without a `nullable` key and then applies `withNullability`, so the base's mark cannot leak.
- Remaining `nullable: true` sites in `src/planner` build fresh types (CASE, aggregates, IN, params, mutation context), so they never carry a mark. `insert.ts:586` spreads `tableColumnReadType` for the upsert-existing image and keeps the mark, which is correct (a pass-through of the stored row).
- Identity change (widening now returns the same attribute when nothing changes): no `Map`/`WeakMap`/`Set` keyed on `Attribute` or `ScalarType` in `src`; whole suite green.
- Guard selector: the implementer's deviation (spreads of conditional, logical or object expressions are not matched) lets `{ ...(c ? a : b), nullable: true }` through. Accepted: the named-field copies in `change-scope.ts` would otherwise need rewriting, the eslint comment states the exemption, and per the doc's argument a missed site can only loosen a future declaration comparison, never a query answer.
- Docs: `types-inference.md`, `types.md`, `usage-types.md`, `module-capabilities.md` read in full at the changed sections and match the code. `yarn docs:check` OK.

**Found and fixed (minor)**
- Function types could create the state, contradicting "only `tableColumnReadType` creates it" (the handoff's first open question). A plugin writing `declaredNotNull: true` into a scalar return type, a table-valued function's column type, or an `inferReturnType` result would announce the state from a call, and the shape-check follow-up would then accept a `not null` declaration over it. Fixed with `withoutDeclaredNotNull` in `common/datatype.ts`, applied in `normalizeScalarType` (`func/registration.ts`), `inferScalarCallType` (`planner/nodes/function.ts`) and the aggregate inference in `planner/building/function-call.ts`. Test: `declared-nullability.spec.ts` "a function type cannot create the state" (both rows fail with the strips reverted). Doc: one sentence under "Where it starts". The expressions follow-up ticket gained a sentence saying its two-run mark goes after this strip.

**Tripwire**
- Window-function `inferReturnType` is not stripped because only built-ins register window functions: `NOTE:` at `planner/nodes/window-function.ts` in `outputTypeCache`.

**Tests**
- Implementer's spec kept: each case pins a named propagation rule from the doc with real branching, and the implementer showed the outer-join and scalar-subquery rows bite. No tests cut.

**Major findings / tickets filed**: none. Nothing found that needs more than an inline fix.

**Validation**: `yarn workspace @quereus/quereus lint` clean; quereus `test` 11224 passing, 23 pending. Not re-run in review: `test:store` and `test:repr-strict` (the review change only touches function type normalization, which neither mode treats differently) and other workspaces (no public signature changed; `normalizeScalarType` returns the same object unless a mark is present).
