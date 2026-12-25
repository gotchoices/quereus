---
description: `where o.id = ?` finds the row when the text `'5'` is bound for a numeric key. The same filter in a query that joins another table on that key returns nothing, or raises an error in a module that checks the type of a seek value.
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/util/fd-utils.ts   # `constantValueOf` (1670), `constantValueEquals` (1692)
  - packages/quereus/src/planner/nodes/plan-node.ts   # `ConstantValue` (200)
  - packages/quereus/src/planner/rules/predicate/rule-predicate-inference-equivalence.ts   # `synthesizeEquality` (116), `valueSignature` (159)
  - packages/quereus/src/planner/analysis/update-lineage.ts   # `constantValueToExpr` (232)
  - packages/quereus/src/planner/building/coercion.ts   # `wrapInCast` (126), read, not changed
  - packages/quereus/test/optimizer/rule-predicate-inference-equivalence.spec.ts
  - packages/quereus/test/optimizer/fd-equivalence.spec.ts
  - docs/optimizer-fd.md   # the listing (30) and the paragraph on constant bindings (175)
  - docs/optimizer-rules.md   # `rulePredicateInferenceEquivalence` (54)
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table orders (id integer primary key);
create table lines (id integer primary key, order_id integer, qty integer);
insert into orders values (5);
insert into lines values (1, 5, 3);

select o.id, l.qty from orders o join lines l on l.order_id = o.id where o.id = ?;
```

| Bound | Expected | Today |
|---|---|---|
| `5` | the row | the row |
| `'5'` | the row | nothing |

A cast in the query does not help: `where o.id = cast(? as integer)` returns nothing for `'5'` and for `5.7`. Without the join, both find the order.

# Why

1. Text is bound, so the comparison is built as `o.id = cast(? as numeric)`.
2. `constantValueOf` removes the cast and records "`o.id` has the value of `?`".
3. `rulePredicateInferenceEquivalence` combines that with `l.order_id = o.id` and adds `l.order_id = ?`, without a cast.
4. That condition moves down to `lines` and compares the number 5 with the text `'5'`.

For the same reason a bare `:p` and `cast(:p as integer)` count as one value when facts are merged (`mergeConstantBindings`). They can differ.

# Expected

A condition the optimizer adds tests the same value as the condition it was taken from.

# Direction

The value a column is pinned to includes its cast.

- `ConstantValue` gets a third form, `{ kind: 'cast', operand, targetType, synthetic }`. `constantValueOf` returns it for a parameter under a cast, also when casts are nested. `collate` is still ignored, because it does not change the value.
- It is a form of its own, and not a field on `parameter`, so that code which knows only parameters can't use the unconverted one by mistake.
- `constantValueEquals` and `valueSignature` compare the operand, the target type and `synthetic`.
- The rule builds the cast again with `wrapInCast`. **The parameter under it gets the type ANY.** With the type of the column, the cast could count as one that changes nothing and be removed.
- `synthetic` has to be kept. A cast the engine added leaves text it can't read as it is. A written cast gives NULL.
- `constantValueToExpr` builds a cast expression.

Every other reader of a constant value looks only at literals (`sat-checker.ts`, `fd-utils.ts` 1498 and 1601), so it skips the new form.

Rejected: record nothing for a parameter under a cast. The result would be right, but the joined table would lose its index seek whenever text is bound.

# Edge cases

- Text that is no number, or a number no row has (`'10.5'`): nothing is found, as without the join.
- A `date` key with `'2024-01-02T00:00:00Z'` bound: both tables see the converted date.
- A cast that gives NULL: no row, as today.
- Outer joins: the rule adds nothing for the side that can be filled with NULL. That does not change.
- `∅ → col` still holds. The converted value is the same for every row of one execution.

# Formats

Nothing stored changes. `BUILTIN_SEMANTICS_EDITION` does not rise: the body of a stored view has no parameters, and a cast of a literal is computed before these rules read it.

The change scope of such a query keeps its form, and its content is corrected. The watch on the joined table gets the `conversion` it lacked, so it watches 5 and not `'5'`. Its parameter type reads ANY and no longer the column's type. `query_plan()` can show the new form in `physical`.

`ConstantValue` can be reached from the public function schema. Name the new form in the release notes, for authors of plugins that read constant bindings.

# Not part of this ticket

- **Literals under a cast.** `bug-a-check-that-compares-a-date-with-text-makes-queries-lose-rows` makes `constantValueOf` report the converted literal. Either order. Until it lands, a literal under a cast is reported as it is today.
- **A constant with a cast in a branch of a view.** `peelToLiteral` (`planner/mutation/set-op.ts` 1550) removes the cast from a constant that a branch of a `union all` view selects. With `cast('1' as integer) as kind`, `delete from v where kind = 1` skips that branch. Found by reading. File it when this one lands.

# Tests

- `rule-predicate-inference-equivalence.spec.ts`:
  - `'10'` bound to a joined primary key, and to a joined column without an index. Both fail today. The first becomes a seek and the second stays a filter.
  - `cast(? as integer)` with `'10'` and with `10.7`. Fails today.
  - `'10.5'` and `'11'` find nothing. These pass today as well.
  - A `date` key with `'2024-01-02T00:00:00Z'`. Fails today. Any parameter compared with a date, time or JSON column gets a cast, not only text for a number.
  - The plan shows the cast on the joined table's condition.
- `fd-equivalence.spec.ts`: the binding keeps its cast, `synthetic` or not. Equal casts of one parameter merge. A bare parameter, and a cast to another type, stay apart.
- `change-scope-analyzer.spec.ts`: the watch on the joined table has the conversion.

# Not verified

- That no existing test expects the added condition without its cast. The ones with a parameter in a joined query (`fd-equivalence.spec.ts` 294, `rule-predicate-inference-equivalence.spec.ts` 93, `change-scope-analyzer.spec.ts` 261 and 272) bind a number or nothing, and then there is no cast.
