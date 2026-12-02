description: A column declared never empty but not verified now keeps that status through calculations whose only possible source of an empty result is that unverified column (for example `price * qty` or `name || 'x'`), instead of becoming plainly optional the moment it is calculated on.
prereq: declared-vs-verified-third-nullability-state
architecture: docs/types-inference.md#declared-and-verified-nullability
files:
  - packages/quereus/src/common/datatype.ts (`declaredReading`, `inferUnderBothReadings`)
  - packages/quereus/src/planner/nodes/scalar.ts (`UnaryOpNode`, `BinaryOpNode`, `CaseExprNode`, `CastNode`, `BetweenNode` — each `generateType`)
  - packages/quereus/src/planner/nodes/function.ts (`inferScalarCallType`)
  - packages/quereus/test/declared-nullability.spec.ts
  - docs/types-inference.md, docs/plugins.md
----
Part of "keep declared apart from verified". The prereq added the third nullability state on `ScalarType` (`nullable: true, declaredNotNull: true`, "declared NOT NULL, stored rows unverified"), produced only by a table column read over a module that declares `permitsGrandfatheredNotNullViolators`. Before this ticket every expression node built a fresh type and dropped the mark.

## What landed

An expression is "declared, unverified" when it can be NULL only because an unverified operand might be NULL. `inferUnderBothReadings(operandTypes, infer)` (`common/datatype.ts`) runs a node's one existing inference on its operands as they are (the verified run). When that run is nullable and some operand is unverified, it runs the inference again with each unverified operand read as not null (`declaredReading`). If the second run is not nullable, the result is the verified run with the mark; otherwise the verified run stands. A query over verified columns infers each node once, as before.

Used by `UnaryOpNode`, `BinaryOpNode` (bodies moved into `private inferType`), `CaseExprNode` (over the `then`/`else` arms only), `CastNode` (wrapping `castedScalarType`), `BetweenNode`, and `inferScalarCallType`, which strips any mark a plugin's `inferReturnType` returns on both runs. Unchanged by design: `CollateNode` (spreads its operand, so the mark already passes), aggregates and window functions, `IN`/`EXISTS`, literals, parameters, and `WriteCoercionNode`. `docs/types-inference.md` gives the rule and a table of examples; `docs/plugins.md` now requires `inferReturnType` to be pure.

Nothing reads `declaredNotNull` on an expression column yet. The consumers are `declared-vs-verified-shape-checks-compare-declarations` and `declared-vs-verified-lens-prover-reads-column-state`.

## Review findings

Read the diff of `ticket(implement): declared-vs-verified-expressions-carry-declared-nullability` before the handoff, then the surrounding code of each changed node.

- **Correctness of the helper.** `withNullability(verified, { nullable: true, declaredNotNull: !declared.nullable })` sets or strips the mark explicitly, so a verified result that spread an operand's mark (none do today; `castedScalarType`, `UnaryOpNode`, `BinaryOpNode`, `CaseExprNode` and `BetweenNode` all build fresh objects) is still corrected by the declared run. `declaredReading` keeps collation fields, so `BinaryOpNode`'s collation resolution sees the same inputs on both runs. A collation conflict throws on the verified run, before the declared run. No problems found.
- **Inference reading state outside its operands.** If an `inferType` read `this.left.getType()` directly, the declared run would see verified types and silently disagree. Checked `UnaryOpNode.inferType`, `BinaryOpNode.inferType`, `CaseExprNode.inferType` (reads `this.elseExpr` only for its presence, which does not depend on nullability), `castedScalarType` and the `BetweenNode` closure: each reads operand types only from its argument. No problems found.
- **Coverage of scalar node kinds.** Listed every scalar plan node class (`grep "class .* implements .*ScalarNode"` in `planner/nodes`). The ones not using the helper are the ones the ticket excluded, each with a fixed or pass-through nullability. No problems found.
- **`this` binding of `inferReturnType`** (raised by the implementer). `inferScalarCallType` now calls a destructured function, so `this` is undefined where it used to be the schema object. Grepped every `inferReturnType(` definition in `packages/*/src` and `packages/*/test` for `this.`: none (the only hit, `window-function.ts:50`, is a caller). Registration copies the function off the options object, so `this` was never the plugin's object anyway. No change made.
- **Doubled `inferReturnType` calls.** Happen only when an operand is unverified and the first answer is nullable, and the result is cached per node. The purity rule is documented in `docs/plugins.md`. No tripwire needed: nothing to measure until a module declaring the capability exists outside tests.
- **Interactions.** `nullable` is unchanged for every expression (the native-module test pins that for each expression in the table), so no planner decision, strict-mode announced-type check or DML NOT NULL check can change. No code compares whole `ScalarType` objects for equality (grepped for type-equality helpers and `JSON.stringify` of types: none).
- **Tests.** The expression table test pins one row per node kind and per row of the docs table; it tests the specified rule on logic with real branching. The native-module test checks that the fast path changes nothing; it is cheap and reuses the same table. No tests cut, none added.
- **Docs.** `docs/types-inference.md` and `docs/plugins.md` match the code. No other doc described expressions dropping the mark (grepped `docs/` and the package README). Doc comments elsewhere naming `BinaryOpNode.generateType` as the type entry point are still correct.
- **Stale board text (fixed).** Two open implement tickets described this change as not yet landed: `declared-vs-verified-lens-prover-reads-column-state` ("plainly nullable until … lands") and `declared-vs-verified-shape-checks-compare-declarations` ("until … lands … must still be declared `null`"). Updated both bullets to say it has landed and how an expression column now derives (`v || 'x'` carries the mark; `nullif(v, '')` stays plainly nullable).
- **Source hygiene.** No narrating comments added; the `BetweenNode` comment explains the rule. File sizes unchanged in practice (`scalar.ts` grew by a few lines).
- **Major findings / tickets filed:** none. **Tripwires added:** none.

## Validation

- `corepack yarn workspace @quereus/quereus run lint`: exit 0.
- `corepack yarn workspace @quereus/quereus test`: 11226 passing, 23 pending.
- The implementer also ran `test:repr-strict` (11236 passing) and `yarn docs:check` (OK). This review changed no code or docs, so those were not re-run.
