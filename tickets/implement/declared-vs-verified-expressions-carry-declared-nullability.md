description: A column that is declared never empty but not verified keeps that status only when a query passes it through untouched; the moment it goes through any calculation the result is treated as plainly optional. A table built from such a calculation would then have to be declared optional for no reason other than the doubt. Carry the status through calculations whose only possible source of an empty result is the unverified column.
prereq: declared-vs-verified-third-nullability-state
architecture: docs/types-inference.md#declared-and-verified-nullability
files:
  - packages/quereus/src/common/datatype.ts (helpers from the prereq; the new `inferUnderBothReadings` goes here)
  - packages/quereus/src/planner/nodes/scalar.ts (`UnaryOpNode.getType` :34-82, `BinaryOpNode.getType` :226-345, `CaseExprNode.getType` :575-636, `CastNode.getType` :774-784, `BetweenNode.getType` :1048-1067)
  - packages/quereus/src/types/cast-semantics.ts (`castedScalarType` :168-178)
  - packages/quereus/src/planner/nodes/function.ts (`inferScalarCallType` :17-23)
  - packages/quereus/src/func/builtins/return-types.ts (`nullPropagatingReturn` :99-113), packages/quereus/src/func/builtins/scalar.ts (`coalesce` inference :131-136)
  - packages/quereus/test/declared-nullability.spec.ts (added by the prereq)
  - docs/types-inference.md, docs/plugins.md
----
Part of "keep declared apart from verified" (see `declared-vs-verified-third-nullability-state` for the model and the helper names). Line numbers are at v5.8.0.

## What is missing after the prereq

The prereq gives a type three states: verified not null (`nullable: false`), declared but unverified (`nullable: true, declaredNotNull: true`), and nullable. The unverified state survives pass-through only. Every expression node builds a fresh type, so `price * qty` over two unverified columns is plainly nullable. Two consequences, both against the first principle that an obligation is never weakened to record a doubt:

- a maintained table whose column is `price * qty` over a module that declares `permitsGrandfatheredNotNullViolators` would have to be declared `null`, while the same table over the memory module must be declared `not null`;
- the lens prover today demotes its nullability error to an advisory for every column of a body that reads only flag-declaring tables, expression columns included. Once the prover reads the column's own state (ticket `declared-vs-verified-lens-prover-reads-column-state`), an expression column would turn back into a deploy-blocking error.

## Design

An expression's result is "declared, unverified" when it can be NULL **only** because an operand that is declared NOT NULL is unverified. That is exactly: the node's own inference says nullable for the operands as they are, and says not nullable when each unverified operand is read as not null. So run the node's existing inference twice instead of writing a second rule per node.

In `common/datatype.ts`:

```ts
/** The type read as its declaration requires: an unverified NOT NULL counts as not null. */
export function declaredReading(type: ScalarType): ScalarType
// isUnverifiedNotNull(type) ? { ...type, nullable: false } : type

/** Runs a type inference under both nullability readings of its operands. */
export function inferUnderBothReadings(
	operandTypes: readonly ScalarType[],
	infer: (types: readonly ScalarType[]) => ScalarType,
): ScalarType
// const verified = infer(operandTypes);
// if (!verified.nullable || !operandTypes.some(isUnverifiedNotNull)) return verified;   // fast path
// return infer(operandTypes.map(declaredReading)).nullable ? verified : { ...verified, declaredNotNull: true };
```

Everything but the mark comes from the verified run. The fast path means a query over tables with no unverified column runs each inference once, as today.

Sites:

- `UnaryOpNode`, `BinaryOpNode`, `CaseExprNode`, `CastNode`, `BetweenNode` — move the body of `getType()` into a private method that takes the operand types as arguments, and have `getType()` call `inferUnderBothReadings` with the operands' types. `CastNode` goes through `castedScalarType(operandType, …)`, which already takes the operand type.
- Scalar function calls — `inferScalarCallType` calls `schema.inferReturnType(argLogicalTypes, argNullable)`. Call it a second time with each unverified operand's nullable as `false` when at least one operand is unverified and the first result is nullable; mark the first result when the second is not nullable. This covers every builtin that derives nullability per call (`nullPropagatingReturn`, `coalesce`) and every plugin function that does, with no change to any of them. Since the prereq's review, `inferScalarCallType` (and the aggregate path in `planner/building/function-call.ts`) pass the schema's result through `withoutDeclaredNotNull`, so a mark a plugin writes itself never survives; set the two-run mark after that strip, not before.
- Nothing to do for: `CollateNode` (spreads its operand's type, so it already carries the mark), aggregates and window functions (they receive logical types only and announce a fixed nullability), `IN` / `EXISTS` (fixed), literals.

Results worth spelling out, each from the two-run rule with no special case:

| Expression over unverified `v`, `w` | Verified run | Declared run | Result |
| --- | --- | --- | --- |
| `v \|\| 'x'`, `v + w` | nullable | not null | declared, unverified |
| `coalesce(v, w)` | nullable | not null | declared, unverified |
| `coalesce(v, 'x')` | not null | — | verified not null |
| `nullif(v, '')` | nullable | nullable | nullable |
| `case when c then v end` (no `else`) | nullable | nullable | nullable |
| `case when c then v else w end` | nullable | not null | declared, unverified |
| `cast(v as integer)` where the cast can fail to NULL | nullable | nullable | nullable |
| `v / w` (division announces nullable for a zero divisor) | nullable | nullable | nullable |
| `v is null` | not null | — | verified not null |

The "verified run" and "declared run" columns are what each node's **existing** rule answers; this ticket adds no rule of its own. `BinaryOpNode` already announces nullable for some non-null operands (`scalar.ts` :255-271: only a closed set of `+`, `-`, `*` shapes is null-propagating; division is not), so before writing a test row for an arithmetic operator, read what the node announces for those operand types over the plain memory table: if that is nullable, the row's result is "nullable", not "declared, unverified".

## Design constraints

- Run the node's one inference twice. Do NOT write a parallel "declared nullability" rule beside any node's existing rule: two rules drift.
- Take `logicalType`, collation and `isReadOnly` from the verified run only.
- Keep the fast path: do NOT run an inference twice when no operand is unverified.
- Do NOT read `declaredNotNull` for any decision inside an inference; it is produced here and consumed only by shape checks and the lens prover.
- A function's `inferReturnType` must be pure, because it may now be called twice per call site. Say so in `docs/plugins.md`; do NOT cache across calls (`ScalarFunctionCallNode.withChildren` re-infers).

## Edge cases & interactions

- **Operand on the null-supplied side of an outer join** — its reference is plainly nullable (prereq chain), so both runs say nullable. Test row.
- **Mixed operands** — unverified `v` and a column declared `null`: both runs nullable → nullable. Test row.
- **Nested expressions** — the mark composes because each node reads its operands' already-computed types: `upper(v || w)` is unverified. Test row.
- **Comparison-group coercion** — operands may be wrapped in casts before inference (`inferScalarCallType`'s doc); the cast node applies the same rule, so a cast that cannot produce NULL keeps the mark and a converting cast does not. By the `cast` rows.
- **Functions with a fixed `returnType` and no `inferReturnType`** — no second run; the fixed type stands. By inspection.
- **Aggregates** — `min(v)`, `sum(v)` stay plainly nullable (an empty group is NULL by structure); `count(v)` is not null. Test row for `min`.
- **Constant folding** — a folded literal takes `node.getType()` as its type (`analysis/const-pass.ts` :260), so a folded expression keeps whatever the node said. An expression over a column is not constant, so the mark does not reach a literal in practice. By inspection.
- **Announced types** — `nullable` values are unchanged for every query; only `declaredNotNull` appears on more columns. The suite passing unchanged verifies the first half.

## Test

Extend the table in `packages/quereus/test/declared-nullability.spec.ts` with the rows of the table above plus the edge-case rows (outer-join operand, mixed operands, nested, `min(v)`), and change the prereq's `v || 'x'` row from `true, undefined` to `true, true`. One assertion that the same expressions over the plain memory table are unchanged (`false, undefined` where they were).

## Docs

- `docs/types-inference.md` § Declared and verified nullability — replace "expressions drop it" with the two-run rule and the table above.
- `docs/plugins.md` — where `inferReturnType` is described: it may be called more than once per call site and must be pure.

## TODO

- Add `declaredReading` and `inferUnderBothReadings`.
- Convert the five expression nodes and `inferScalarCallType`.
- Extend the spec.
- Update the two docs; `yarn docs:check`.
- `yarn lint`, `yarn test`, `yarn test:repr-strict`.
