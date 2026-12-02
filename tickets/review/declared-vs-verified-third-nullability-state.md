description: A column's type now records two things separately: whether a read can yield empty values, and whether the schema declares the column never empty. A column declared never empty on storage that does not check its old rows reads as "declared, not verified", and that state survives when the column is passed through a query unchanged.
prereq: declared-vs-verified-outer-join-reference-keeps-not-null, filter-narrows-is-not-null-column-type
architecture: docs/types-inference.md#declared-and-verified-nullability
files:
  - packages/quereus/src/common/datatype.ts (`ScalarType.declaredNotNull`; `NullabilityState`, `declaresNotNull`, `isUnverifiedNotNull`, `nullSupplied`, `withNullability`, `mergeNullability`)
  - packages/quereus/src/planner/type-utils.ts (`tableColumnReadType`, the only place the state is created)
  - packages/quereus/src/planner/nodes/join-utils.ts (`nullSuppliedColumn`, used by joins, fan-out lookup join, async gather)
  - packages/quereus/src/planner/nodes/fanout-lookup-join-node.ts, async-gather-node.ts, set-operation-node.ts, values-node.ts, subquery.ts, scalar.ts (`WriteCoercionNode`)
  - packages/quereus/src/planner/rules/join/rule-fanout-lookup-join.ts, rules/subquery/rule-scalar-agg-decorrelation.ts
  - packages/quereus/src/planner/scopes/null-supplying.ts
  - packages/quereus/src/func/registration.ts (`normalizeScalarType`)
  - packages/quereus/eslint.config.mjs (the `no-restricted-syntax` guard)
  - packages/quereus/test/declared-nullability.spec.ts (new), test/alter-add-column-delegate.spec.ts
  - docs/types-inference.md, docs/types.md, docs/usage-types.md, docs/module-capabilities.md
  - tickets/blocked/invariant-register-outgrows-word-cap.md (register entry appended to the held-back list)
----
First step of "keep declared apart from verified" (requested from Lamina's board, `per-constraint-trust-state-replaces-grandfathering-flags`; direction decided by Nathan Allan, 2026-12-01). No planner conclusion and no shape check changes here; those are `declared-vs-verified-shape-checks-compare-declarations` and `declared-vs-verified-lens-prover-reads-column-state`.

## What landed

`ScalarType` keeps `nullable: boolean` (a read may yield NULL; every planner conclusion still reads only this) and gains optional `declaredNotNull?: boolean`, meaningful only with `nullable: true`:

| State | `nullable` | `declaredNotNull` |
| --- | --- | --- |
| declared and verified | `false` | ignored |
| declared, unverified | `true` | `true` |
| nullable | `true` | absent |

- **Helpers** in `common/datatype.ts`: `declaresNotNull` (the obligation reading), `isUnverifiedNotNull`, `nullSupplied` (plainly nullable, drops the field; same object when nothing changes), `withNullability(type, state)` (replaces both readings; same object when unchanged), `mergeNullability(a, b)` (nullable if either; declared only if both declare). `NullabilityState` is `{ nullable, declaredNotNull? }`; a `ScalarType` is one, so folds start from the first input's type.
- **Source**: `tableColumnReadType` sets `declaredNotNull: true` when the column is declared NOT NULL and `columnNeverNullOnRead` is false. Nothing else creates it.
- **Null supply → `nullSupplied`**: join attributes and relation types (`join-utils.ts`), fan-out lookup join node and rule (incl. the subquery-branch column reference), async-gather zip non-key columns, `NullSupplyingScope`, both scalar-agg decorrelation column references, `ScalarSubqueryNode.getType` (now: unchanged only when `alwaysYieldsARow`, else `nullSupplied`). Sites that used to short-circuit on `type.nullable` now compare against `nullSupplied`'s result, so an already-nullable unverified column still loses the mark.
- **Merges → `mergeNullability` + `withNullability`**: `SetOperationNode` (`ResolvedDataColumn.nullability` replaces `.nullable`), `ValuesNode.mergedColumnType`, async-gather union-all and zip key columns.
- **Other spread sites the guard flagged**: `WriteCoercionNode` → `withNullability(targetType, { nullable: operand.nullable })` (target type comes from `columnSchemaToScalarType`, so no mark either way; the coercion drops the operand's mark, like `cast`). `normalizeScalarType` → `withNullability(candidate, { nullable: true })`.
- **Guard**: `no-restricted-syntax` in `packages/quereus/eslint.config.mjs` for `src/**/*.ts`, ignoring `src/common/datatype.ts`. Selector: an object literal with a spread child and a `nullable` property whose value is not the literal `false`. **Deviation from the ticket's wording:** spreads whose argument is a conditional, logical or object expression are not matched, so the named-field copies in `change-scope.ts` (`...(x !== undefined ? { x } : {})` beside `nullable: t.nullable`) stay legal without rewriting them. Confirmed by planting `{ ...t, nullable: true }`, `{ ...t, nullable }` and `{ ...(t as ScalarType), nullable: !t.nullable }` (all flagged) and `{ ...t, nullable: false }` plus a change-scope-style copy (both allowed), then deleting the probe.
- **Docs**: `types-inference.md § Declared and verified nullability` (home of the rule: states, propagation, why a mistake cannot change an answer, guard, rejected alternatives) plus a pointer from § Filters' "Modules that grandfather NULLs" paragraph; `types.md` ScalarType sketch + one sentence; `usage-types.md` § NULL Handling paragraph on announced types; `module-capabilities.md` `permitsGrandfatheredNotNullViolators` row. The register has 13 words of room, so the drafted entry went to `tickets/blocked/invariant-register-outgrows-word-cap.md` under "Type invariant drafted but held back for room", per that ticket's precedent.

## Tests

- `test/declared-nullability.spec.ts` (new; memory module subclass declaring `permitsGrandfatheredNotNullViolators`, plus a plain memory table). Asserts `getColumnDefs()` `[nullable, declaredNotNull]`:
  - pass-through over the flagged table (direct, view, CTE, subquery in FROM, `where`, `order by`, `limit`, `distinct`, `collate nocase`) → `true, true`;
  - the same shapes over the plain table → `false, undefined` (native modules never produce the state);
  - left join: padded side bare column and `select *` → `true, undefined`; preserved side → `true, true`;
  - `union all` flagged∪flagged, flagged∪plain NOT NULL (both orders) → `true, true`; flagged∪declared-`null` column (both orders) → `true, undefined`;
  - `(select v from flagged where id = 1)` → `true, undefined`; `v || 'x'` → `true, undefined` (the expressions follow-up changes this row).
  - Checked that it bites: with `nullSupplied` temporarily reverted to `type.nullable ? type : { ...type, nullable: true }`, the outer-join and scalar-subquery cases fail.
- `test/alter-add-column-delegate.spec.ts`: the "announced nullable on read" assertion also checks `declaredNotNull === true`.

## Validation

`yarn workspace @quereus/quereus lint` clean; quereus `test` 11223 passing; `test:repr-strict` 11233 passing; `yarn build` then `test:store` 11216 passing; every other workspace's `test` green; `yarn docs:check` OK (types.md now 11,753 words, 247 under the cap). The one-line simplification of `tableColumnReadType` after the full runs was re-checked with `tsc` and the two affected specs only.

## For the reviewer: known gaps and judgement calls

- **Function return types pass through as registered.** `ScalarFunctionCallNode.getType` returns `functionSchema.returnType` (or the `inferReturnType` result) as is, so a plugin that writes `declaredNotNull: true` into a return type would announce the state from a call. Built-ins never set it, and nothing reads it for a conclusion yet. `normalizeScalarType` only strips it when it has to fill in a missing `nullable`. Decide whether the shape-check ticket should strip it at registration.
- **`nullSuppliedColumn` placement**: in `join-utils.ts` (generic over anything with a `type: ScalarType`), not in `common/datatype.ts`, because `Attribute` lives in the planner. Async gather imports it from there.
- **Identity changes**: join/fan-out/zip widening used to allocate a new attribute even when it was already nullable; it now returns the same object when nothing changes. No test depends on identity (whole suite green), but a reviewer may want to confirm no cache keys on attribute object identity.
- **Plan formatting untouched**: `formatScalarType` prints only the logical type name, and no golden plan serializes nullability, so the state is not shown in `explain`.
- **Prereq interaction checked** (the filter ticket asked whichever landed second to check it): `FilterNode` narrowing sets `nullable: false` over a spread, which the guard allows and which makes the field ignored. That is correct: the filter removed the violating rows.
- **Recursive CTE** keeps the base case's state for the whole CTE, unchanged; the existing `bug-recursive-cte-announces-base-case-nullability` covers the related `nullable` defect.
- **Not covered by a test, by inspection only**: `ValuesNode` and async-gather merges (same helper as set operations); a scalar subquery that always yields a row keeps its column type; physical join nodes take the logical join's already-widened attributes through `preserveAttributeIds`.
