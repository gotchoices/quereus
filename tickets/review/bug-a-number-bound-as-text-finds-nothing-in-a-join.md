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

# Choices to check

- **`targetType` is the resolved type's name**, not the name as written, so `int` and `integer` are one value. The change scope names its conversion the same way.
- **The operand of a cast can't be a literal.** The type `ParameterConstant` rules it out, because a literal under a cast is already reported as its converted value.
- **`constantValueToExpr` loses `synthetic`**, since a cast in SQL text is always a written one. Nothing evaluates that expression today: `func/builtins/schema.ts` reads only the keys of the map. A `NOTE:` at the site says what to handle if a write ever does.

# Tests

Every test below was also run against the old source, and failed there.

| Test | What it verifies |
|---|---|
| `rule-predicate-inference-equivalence.spec.ts`, "finds the row of u / w the converted value names" | rows for `'10'`, `cast(? as integer)` with `'10'` and `10.7`, none for `'10.5'` and `'11'`; once with a joined key, once with a joined column without an index |
| same file, "converts the text bound for a date key on both tables" | the `date` case |
| same file, "keeps the cast in the seek and in the filter it infers" | the joined key is still found by a seek, and both plans show the cast |
| `fd-equivalence.spec.ts`, "keeps the casts around a parameter in the binding" | added, written and nested casts |
| same file, "merges equal casts of one parameter and keeps every other form of it apart" | merging |
| `change-scope-analyzer.spec.ts`, "a table joined on the filtered key is watched by the converted value" | the watch on the joined table |

Results: all 476 spec files of `packages/quereus` pass (11,706 tests, 23 pending), and so do the tests of every other package, lint, type checks and `docs:check`. No existing test expected the added condition without its cast.

# Known gaps

- **Not run in store mode** (`yarn test:store`). The error in a module that checks the type of a seek value was not reproduced either; only the missing rows were.
- **The outer table of such a join is watched as a whole**, not by its key. It was so before, also with a number bound. It reports too much and misses nothing.
- **`docs/optimizer-fd.md` has 11,997 of 12,000 allowed words**, and had 11,999 before. The next addition needs a split.

# Filed

`bug-a-write-through-a-union-view-skips-a-part-whose-constant-has-a-cast` (backlog), the view fault this ticket asked to file. It was found by reading; it is now reproduced, for `delete`, `update` and `insert`.
