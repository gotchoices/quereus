---
description: A filter on a numeric or date key with text bound to it (`where o.id = ?` with `'5'`) found nothing when the query joined another table on that key. The condition the optimizer adds for the joined table now converts the bound value the same way the original condition does.
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/nodes/plan-node.ts   # `ConstantValue`, new `ParameterConstant`
  - packages/quereus/src/planner/util/fd-utils.ts   # `constantValueOf`, `parameterConstantOf`, `constantValueEquals`
  - packages/quereus/src/planner/rules/predicate/rule-predicate-inference-equivalence.ts   # `synthesizeLiteral`, `synthesizeParameter`, `valueSignature`
  - packages/quereus/src/planner/analysis/update-lineage.ts   # `constantValueToExpr`
  - packages/quereus/src/planner/scopes/param.ts   # `DEFAULT_PARAMETER_TYPE` is exported
  - packages/quereus/test/optimizer/rule-predicate-inference-equivalence.spec.ts
  - packages/quereus/test/optimizer/fd-equivalence.spec.ts
  - packages/quereus/test/optimizer/change-scope-analyzer.spec.ts
  - docs/optimizer-fd.md   # the type listing and § Constant bindings
  - docs/optimizer-rules.md   # `rulePredicateInferenceEquivalence`
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What was wrong

```sql
select o.id, l.qty from orders o join lines l on l.order_id = o.id where o.id = ?;
```

With `'5'` bound, the filter is built as `o.id = cast(? as numeric)`. The optimizer recorded "`o.id` has the value of `?`", without the cast, and added `l.order_id = ?` for the joined table. That compared the number 5 with the text `'5'`.

# What was done

- **The recorded value includes its casts.** `ConstantValue` has a third form, `{ kind: 'cast', operand, targetType, synthetic }`, nested when the casts are. `synthetic` is true for a cast the planner added; it selects the conversion.
- **The rule builds the casts again** with `wrapInCast`. The parameter under a cast has the type ANY, so the cast is not taken for one that changes nothing.
- **Two values count as the same only if the casts agree too.** A bare `:p` and `cast(:p as integer)` no longer merge.
- **Docs and release note.** § Constant bindings was shortened to make room. The note is in `.release-notes.pending.md` (not tracked by git), under wrong results and under module authors.

| Bound | Condition | Before | Now |
|---|---|---|---|
| `'5'` | `o.id = ?` | nothing | the row |
| `'5'`, `5.7` | `o.id = cast(? as integer)` | nothing | the row |
| `'5.5'` | `o.id = ?` | nothing | nothing |
| `'2024-01-02T00:00:00Z'` | `d = ?` on a `date` key | nothing | the row |

# Choices made

- **`targetType` is the resolved type's name**, not the name as written, so `int` and `integer` are one value. The change scope names its conversion the same way.
- **The operand of a cast can't be a literal.** The type `ParameterConstant` rules it out, because a literal under a cast is already reported as its converted value.
- **`constantValueToExpr` loses `synthetic`**, since a cast in SQL text is always a written one. Nothing evaluates that expression today.

# Review findings

No defect was found and no source, test or doc was changed in this pass.

**Correctness, checked by running.** All scripts below were temporary and are deleted.

- **Same rows with the rule on and off.** 5,742 queries were run with `predicate-inference-equivalence` enabled and again with it disabled, over inner joins in both orders and left joins. They covered 8 column types (integer, real, date, datetime, json, boolean, text, any), some joins of two different types, 11 forms of the comparand including nested casts, and 18 bound values including NULL, a blob, a bigint, an empty string and unreadable text. No result differed; 1,195 of the queries returned rows. The plans of one query were compared to confirm that the switch works: a seek on the joined table with the rule, a full index scan without it.
- **Other query shapes.** `join … using`, a three-table join with a named parameter, and one parameter used both bare and under a cast in the same filter all give the right rows.
- **Store mode**, which the implementer had not run. The ticket's queries were run against the LevelDB store behind the isolation layer, with a joined key, an indexed column that is not a key, a date key, and unreadable text. All were right. `yarn test:store` passes (11,699 tests, 30 pending).

**Correctness, checked by reading.**

- **Readers of a constant value.** The contradiction check and the guard checks in `fd-utils.ts` use literals only. The projection, join and aggregate code moves column indexes and does not look at the value. The check on facts a table function advertises looks at column indexes only.
- **The parameter typed ANY under a rebuilt cast.** The conversion at run time depends on the target type and `synthetic`, not on the operand's type, so the ANY cannot change a value.
- **The target type's name survives the round trip**: the rebuilt cast resolves the name to the same registered type.
- **`constantValueToExpr`.** Confirmed that `func/builtins/schema.ts` is the only consumer that inspects these defaults, and that it reads only the keys. The `NOTE:` at the site is accurate.

**Tests.** Kept as written. Each covers a separate behaviour with a real branch: rows, plan shape, extraction, merging, change scope. None was added, because the comparison above found nothing that they miss.

**Docs.** `optimizer-fd.md`, `optimizer-rules.md` and the pending release note match the code. The other documents that mention constant bindings make no statement about casts of parameters, so they needed no change.

**Source hygiene, resources, performance.** Splitting `synthesizeEquality` into a literal and a parameter function is an improvement. No resources are held. The joined table keeps its index seek. Nothing to report.

**Tripwires.** One, recorded by the implementer: the `NOTE:` in `constantValueToExpr` (`update-lineage.ts`), about a write that would evaluate the default. `docs/optimizer-fd.md` is 3 words below its limit; `docs:check` already warns about it, so nothing was added.

**Seen, not part of this change.** A statement prepared and run with a number refuses text on a later run ("Parameter type mismatch … expected INTEGER"). That check is in `core/statement.ts`, which this change does not touch. It reports an error and never a wrong result.

**Tickets.** None filed in review. The one filed by the implementer, `bug-a-write-through-a-union-view-skips-a-part-whose-constant-has-a-cast`, has its own cause and code site, and no other open ticket names `peelToLiteral`.

**Validation.** `yarn test` passes in every package (11,706 in `packages/quereus`), and so do `yarn test:store`, the `packages/quereus` lint with its type check of the tests, and `docs:check`.

# Known limits

- **The error raised by a module that checks the type of a seek value was not reproduced**, before or after the fix. The value it would now receive is the converted one.
- **The outer table of such a join is watched as a whole**, not by its key. It was so before, also with a number bound. It reports too much and misses nothing.
