description: A column declared never empty but not verified now keeps that status through calculations whose only possible source of an empty result is that unverified column (for example `price * qty` or `name || 'x'`), instead of becoming plainly optional the moment it is calculated on. Review the change.
prereq: declared-vs-verified-third-nullability-state
architecture: docs/types-inference.md#declared-and-verified-nullability
files:
  - packages/quereus/src/common/datatype.ts (`declaredReading`, `inferUnderBothReadings`)
  - packages/quereus/src/planner/nodes/scalar.ts (`UnaryOpNode`, `BinaryOpNode`, `CaseExprNode`, `CastNode`, `BetweenNode` — each `generateType`)
  - packages/quereus/src/planner/nodes/function.ts (`inferScalarCallType`)
  - packages/quereus/test/declared-nullability.spec.ts
  - docs/types-inference.md, docs/plugins.md
----
Part of "keep declared apart from verified". The prereq introduced the third nullability state on `ScalarType`: `nullable: true, declaredNotNull: true` ("declared NOT NULL, stored rows unverified"), produced only by a table column read over a module declaring `permitsGrandfatheredNotNullViolators`. Before this ticket every expression node built a fresh type and dropped the mark.

## What changed

**Rule.** An expression is "declared, unverified" when it can be NULL only because an unverified operand might be NULL. Each node runs its one existing inference twice instead of carrying a second rule:

- `inferUnderBothReadings(operandTypes, infer)` in `common/datatype.ts` runs `infer` on the operands as they are (verified run). When that result is nullable and some operand is unverified, it runs `infer` again with each unverified operand read as not null (`declaredReading`). If the second run is not nullable, the verified result is returned with the mark; otherwise the verified result stands. The slow path sets both readings through `withNullability`, so the result reflects the declared run exactly even if `infer` were to spread an operand.
- Fast path: one run when no operand is unverified or the verified run is already not nullable, so nothing changes for queries over verified columns.

**Sites.**

- `UnaryOpNode`, `BinaryOpNode`: body moved into `private inferType(...)` taking operand types; `generateType` calls the helper.
- `CaseExprNode`: operands passed are the `then`/`else` arms only (WHEN conditions and the base expression don't affect the result type), so an unverified WHEN operand does not trigger a second run.
- `CastNode`: wraps `castedScalarType(operandType, target)`. The emit-time caller of `castedScalarType` (`runtime/emit/operand-comparator.ts`) is untouched; it reads collation and routing only.
- `BetweenNode`: collation check stays before the helper; inference is the any-operand-nullable rule.
- `inferScalarCallType`: both runs go through `withoutDeclaredNotNull(schema.inferReturnType(...))`, so a mark a plugin writes is still stripped and only the two-run rule can set one. Covers `ScalarFunctionCallNode.withChildren` re-inference too.
- Not changed (by design, per ticket): `CollateNode` (spreads its operand, already passes the mark), aggregates and window functions (logical types only, fixed nullability), `IN`/`EXISTS`, literals, `WriteCoercionNode` (DML write path, drops the mark through `withNullability`).

`BinaryOpNode`'s collation-conflict throw stays inside `inferType`; the verified run throws first, so a conflicting expression never reaches the declared run.

## Tests

`packages/quereus/test/declared-nullability.spec.ts` (both test tables now have `v, n, w` text and `i, j` integer columns; the `select *` outer-join row's column index moved from 4 to 7):

- *an expression keeps the state when only an unverified operand can make it NULL* — one row per node kind and per case in the docs table: `v || 'x'`, `i + j`, `-i`, `i between 1 and j`, `coalesce(v, w)`, `case … else w end`, `cast(i as text)`, `upper(v || w)` (nested) → declared, unverified; `coalesce(v, 'x')`, `v is null` → verified not null; `nullif(v, '')`, `case` without `else`, `cast(v as integer)`, `i / j`, `v || n` (mixed with a nullable column), `min(v)`, and `f.v || 'x'` from the padded side of a left join → plainly nullable.
- *the same expressions over a native module announce what they did before* — the same expressions over the memory table announce the expected `nullable` and no mark.
- The prereq's `v || 'x'` row (which pinned the old drop) is replaced by the above; `infers_declared(v)` still announces plainly nullable, since that plugin's inference is nullable under both readings.

## Validation run

- `yarn workspace @quereus/quereus run lint` (eslint + test typecheck): clean.
- `yarn workspace @quereus/quereus test`: 11226 passing, 23 pending.
- `yarn workspace @quereus/quereus test:repr-strict`: 11236 passing, 13 pending.
- `yarn docs:check`: OK.
- Not run: the root `yarn test` across other workspaces. They consume quereus through its built `dist`, and no module in any package declares `permitsGrandfatheredNotNullViolators` (only test modules do; `grep -rln permitsGrandfatheredNotNullViolators packages/*/src` hits only quereus's capability, lens-prover and capture-correlation code), so no announced type outside quereus's own tests can change.

## For the reviewer

- `inferReturnType` is now called twice per call site when an operand is unverified and the first answer is nullable. `docs/plugins.md` gains a rule: it must be pure, keep no state, return a fresh object; a `declaredNotNull` it returns is ignored. Builtins already return fresh objects (`nullPropagatingReturn`'s doc says so). `inferScalarCallType` destructures `inferReturnType` off the schema; the field is typed as a function property (not a method) and registration copies it from the options object, so the `this` it saw before was the schema object, not the plugin's — check nothing relies on `this` there.
- Nobody consumes the mark on expression columns yet: the shape-check ticket (`declared-vs-verified-shape-checks-compare-declarations`) and the lens-prover ticket (`declared-vs-verified-lens-prover-reads-column-state`) will. The "propagation mistake cannot change a query answer" argument in the docs still holds, because no planner decision reads `declaredNotNull`.
- Several doc comments elsewhere name `BinaryOpNode.generateType` as where the announced type and collation validation live (`analysis/binary-operator-class.ts`, `analysis/comparison-collation.ts`, `building/expression.ts`, `func/builtins/scalar.ts`). `generateType` is still the entry point, now calling `inferType`, so I left them as they are.
