---
description: `select name as n from tasks order by n, id` fails with "Column not found: n", because `id` is not selected. When the alias has the name of a stored column, there is no error and the rows come in the wrong order; with `limit` the wrong rows come back.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/sql-select.md
files:
  - packages/quereus/src/planner/building/select-modifiers.ts   # `buildFinalProjections` (20), `shouldApplyOrderByBeforeProjection` (207)
  - packages/quereus/src/planner/building/select-ordinal.ts   # `buildOrdinalAwareExpression` (105)
  - docs/sql-select.md   # § 3.5
repro: run on v6.3.0. The source of v6.4.0 has the same logic.
severity: wrong-result
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

`tasks(id, name, a, c)` with the rows `(1, 'b', 1, 0)` and `(2, 'a', 2, 0)`.

| Query | Expected | Today |
|---|---|---|
| `select name as n from tasks order by n, id` | a, b | `Column not found: n` |
| `select -a as a from tasks order by a, c` | -2, -1 | -1, -2 |
| `select -a as a from tasks order by a, c limit 1` | -2 | -1 |

Each is right without the column that is not selected. The order of the keys does not matter. Joins, `distinct` and an alias inside an expression (`order by lower(n), id`) fail in the same way. The silent form needs an alias that hides a stored column with other values.

# Why

A sort key that is not selected moves the whole sort below the projection. `buildFinalProjections` then builds every key against the input columns only, where the names of the select list do not exist. Only positions (`order by 1`) are translated.

# Expected

A name in `order by` means the output column of that name when there is one, whatever the other keys are.

# Direction

The sort stays below the projection. Only the lookup of names changes.

- A new `buildPreProjectionSortKeys` puts a scope of output names in front of the input scope. A name found there builds that item of the select list again from the input columns. The names come from the `ProjectNode`, so they are the ones a sort above the projection sees.
- `buildFinalProjections` calls it. `preserveInputColumns` and `selectList` lose their defaults; the one caller passes both.
- `buildSelectListEntry` is split out of `buildOrdinalAwareExpression`, so that names and positions build an item in the same way.

**Exception.** If a key names an item that is non-deterministic or writes, the sort goes above the projection. The item is then computed once, and the sort uses the value that is returned. Such a query failed or sorted wrongly before. It can still fail when the column that is not selected is one that a view or subquery computes, because `rule-projection-pruning` can remove it. A function of the application counts as non-deterministic unless it is registered with `deterministic: true`.

Rejected: always sort above the projection. The missing column would be read through the projection's live source row, and pruning can remove it. Queries that work today would fail.

**The same decision misses expressions.** `shouldApplyOrderByBeforeProjection` looks only at sort keys that are a plain column. With `create view v as select id, name, name || '!' as label from tasks`, the query `select name from v order by lower(label)` keeps its sort above the projection. `ruleProjectionPruning` then removes `label` from the view's projection, because it looks at the outer select list and not at the sort above it, and the sort key has no row to read from. A key that contains any input column missing from the output has to move the sort below the projection, not only one that is such a column. Decide it on the built key (its column references against the attributes of the output), so that names inside functions and subqueries count. Confirmed by a run on 2026-12-29 (review of `bug-a-window-query-ignores-its-final-order-by`): the query fails with "No row context found for column label". The same key in a query with a window function works, because pruning does not look through a `WindowNode`.

# Edge cases

- `order by t.a` is still the table's column.
- A position means the item as it is written; its expression is built without the aliases in scope.
- An output column without an alias counts too: `select t1.v … order by v, t2.x` no longer reports `v` as ambiguous.
- `?` in the select list is an output column named `?`. Leave it out of the scope, because every positional parameter is looked up by that key.
- `order by 1` of `random()` still computes the item twice, as before.
- A named item is computed twice for each row, once for the sort and once for the output. An expensive one costs more than before the change, when the query failed.

# Formats

Nothing in the stored layout changes. A query with `limit`, or an aggregate that depends on order over such a subquery, gives another result, so a stored view can hold wrong rows. Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line.

# Tests

- `test/logic/28.2-orderby-expression-extras.sqllogic`, last section: the three queries above (they fail today), order of the keys, qualified name, expression, `collate`, correlated subquery, position, `distinct`, derived table, join, unknown name.
- `test/order-by-output-column.spec.ts` (new): a non-deterministic item is computed once for each row and sorted by the value returned; `?` in a sort key keeps its own value.
- `docs/sql-select.md` § 3.5 states the rule.
- `28.2-orderby-expression-extras.sqllogic`: `select name from v order by lower(label)` with the view above. Try it before the change. If it does not fail, leave this part out and say why.

# Related

`bug-a-window-query-ignores-its-final-order-by` corrects the same lookup for a query with window functions, in `select.ts`. Either order. Whichever lands second makes § 3.5 say one rule for both, without an exception for windows.

# Not verified

- That a deterministic item built a second time below the projection is always the same expression for `distinct`. The tests with `distinct` settle it.
