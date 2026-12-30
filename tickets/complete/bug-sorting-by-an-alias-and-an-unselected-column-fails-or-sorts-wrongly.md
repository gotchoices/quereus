---
description: Sorting by a result name together with a column that is not selected failed with "Column not found", or sorted by the wrong column without an error. A name in `order by` now always means the result column of that name, and sorting by an expression over an unselected column works over views and joins.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/planner/building/select-modifiers.ts   # `buildFinalProjections`, `sortReadsUnselectedColumn`, `buildPreProjectionSortKeys`, `buildPostProjectionSortKeys`, `createOutputNameScope`
  - packages/quereus/src/planner/building/select-ordinal.ts   # `buildSelectListEntry`
  - packages/quereus/src/planner/building/select.ts   # the window path's name scope
  - packages/quereus/src/planner/scopes/registered.ts   # `resolveSymbol` leaves parameters to the parent
  - packages/quereus/src/planner/rules/subquery/rule-scalar-agg-decorrelation.ts   # comments only
  - packages/quereus/src/schema/derivation-stamp.ts   # history line of edition 2
  - packages/quereus/test/logic/28.2-orderby-expression-extras.sqllogic   # last section
  - packages/quereus/test/order-by-output-column.spec.ts   # new
  - packages/quereus/test/plan/scalar-agg-decorrelation.spec.ts   # one expectation reversed
  - docs/sql-select.md   # § 3.5
  - docs/runtime.md   # § The one binding that does depend on a source-attr context
  - docs/optimizer-rules.md   # the Sort site of `ruleScalarAggDecorrelation`
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What was done

`tasks(id, name, a, c)` with `(1, 'b', 1, 0)` and `(2, 'a', 2, 0)`:

| Query | Before | Now |
|---|---|---|
| `select name as n from tasks order by n, id` | `Column not found: n` | a, b |
| `select -a as a from tasks order by a, c` | -1, -2 | -2, -1 |
| `select -a as a from tasks order by a, c limit 1` | -1 | -2 |
| `select name from v order by lower(label)`, `label` computed by the view `v` | `No row context found for column label` | a, b |

- **Where the sort goes.** `shouldApplyOrderByBeforeProjection` compared bare names in the statement and is gone. `sortReadsUnselectedColumn` builds the keys as for a sort above the projection and asks whether they read an input column that the projection does not put out. A column inside a function or a subquery counts; a column of an enclosing query does not.
- **What a name means below the projection.** `buildPreProjectionSortKeys` puts the output names in front of the input columns. A name found there builds that item of the select list again from the input columns. A position is built without the names.
- **Exception, as the ticket decided.** If a key names an item that is non-deterministic or writes, the sort stays above the projection, and the item is computed once.
- **Parameters.** An unaliased `?` or `:name` in the select list is an output column with that name, and parameters were looked up by the same key. `select ?, id from t order by id * ?` and `select id, ? from t limit ?` gave "? isn't a parameter", before this ticket too. `RegisteredScope`, which holds only columns, no longer answers for a parameter (moved there in review), so the same fault in a query over such a subquery is gone as well: `select id * ? from (select ?, id from t)`. The window path built its output scope by hand and now uses the shared function.
- `BUILTIN_SEMANTICS_EDITION` was already raised for this release; the ticket is on its history line. The release note entry is in `.release-notes.pending.md` (not tracked by git).

# Side effects

- **A plan got better.** `select o.id from o order by (select count(*) from c where c.fk = o.k)` used to run the subquery once per row, because `o.k` was not in the sort's source. It is now turned into a join. A test pinned the old plan; its expectation is reversed. This was Arm B of the backlog ticket `feat-decorrelate-remaining-subquery-sites`, which now describes only the other arm. Nine such queries gave the same rows with the rewrite on and off.
- **`select distinct` with an expression key** over an unselected column places each value by its first row in the sort order, as a plain column key already did. Before, it was the first row read.
- **`order by c.name, i.name` over a joined parent** works. The old check took `c.name` for the selected `i.name`, and join elimination removed `c`. That row, and one that no longer fails for another reason, are struck out in the backlog ticket `bug-valid-queries-fail-with-an-internal-message-over-column-names`.
- The ticket expected a named item to be computed twice per row. For a deterministic function a count showed once: `rule-scalar-cse` shares it between the sort and the projection.
- The keys are built twice while planning when the statement has an `order by` and a projection: once to decide, once for the sort. The time was not measured.

# Known gaps

- **The exception can still fail over a view, a subquery or a joined parent table**: `select random() is not null as r, name from v order by r, label` gives `No row context found for column label`, because projection pruning or join elimination removes the column. It failed before as well, with "Column not found: r". Tracked as a row of the backlog ticket `bug-valid-queries-fail-with-an-internal-message-over-column-names`; § 3.5 tells the user to select the column.
- `order by 1, id` with a non-deterministic first item still computes it twice, as the ticket asked. Documented in § 3.5.
- **Renaming a column rewrites `order by a` in a saved view also when `a` is the alias.** This was already so for `order by a` alone. For `order by a, c` the rewrite used to be right, because the name meant the stored column; now it changes the view's order. Added, with the site, to the existing row of the backlog ticket `bug-renaming-a-column-or-table-breaks-the-views-that-use-it`.
- `yarn bench:gate` was not run.

# Tests

| Test | What it verifies |
|---|---|
| `28.2-orderby-expression-extras.sqllogic`, last section | The queries in the table above; order of the keys; qualified name; name inside an expression, under `collate`, in a correlated subquery; position; `distinct`; derived table with `limit`; unaliased output name in a join; unknown name; expression and subquery keys over a view's computed column; a parent table that join elimination removes |
| `order-by-output-column.spec.ts`, first test | A non-deterministic item is computed once for each row, and rows are sorted by the value returned |
| `order-by-output-column.spec.ts`, second test | A `?` in a sort key keeps its own value above the projection, below it, and with a window |
| `order-by-output-column.spec.ts`, third test (added in review) | A parameter keeps its own value when a subquery in `from` has a column of the same name |
| `scalar-agg-decorrelation.spec.ts`, changed | The subquery in the key is rewritten when its correlation column is not selected |

## Review findings

**Checked.** The `ticket(implement)` diff, then `select-modifiers.ts`, `select-ordinal.ts`, the scope classes and the callers in `select.ts`. About 65 queries were run, most of them also in context-strict mode: aliases that hide a column, stars, duplicate names, joins, left joins, `distinct`, positions, `collate`, `limit` and `offset`, correlated and lateral subqueries, recursive queries, set operations, items that are subqueries, named and positional parameters, windows, grouping, writing through a view with such an `order by`, and a materialized view with one after an insert. Apart from the findings below, each deterministic query gave the rows that § 3.5 describes.

**Found and fixed here**
- The parameter fix worked around a wider fault: the lookup of a parameter could find a column in any scope. `select d.id * ? from (select ?, id from t) d` still failed, also in `where` and `order by`. Fixed once in `RegisteredScope.resolveSymbol`; the name filter in `createOutputNameScope` is gone. One test added.
- Two test comments named the removed `shouldApplyOrderByBeforeProjection` (`07.3.1-group-by-order-by-key.sqllogic`, `grouped-projection-shape.spec.ts`). Corrected.
- The known gap also occurs when join elimination removes a parent table, not only over a view or subquery. § 3.5 and the `NOTE:` at `buildPreProjectionSortKeys` now say so.
- The local release note mentions the subquery case.

**Found and filed.** That gap is reachable with `random()`, so a comment alone was not enough. It is now a row, with queries and site, in the backlog ticket `bug-valid-queries-fail-with-an-internal-message-over-column-names`. No new ticket was filed.

**Noticed and left alone.** `select a as "x:1", c as x, id as x from t` with an `order by` fails with "Symbol 'x:1' already exists", because a duplicate `x` is renamed to `x:1`. This naming is older than the ticket, and it needs a quoted alias of exactly that form.

**Tests.** None cut: each covers a separate rule or a query that failed before. **Tripwires:** none recorded; planning builds the keys twice, but no measurement or condition points to a cost. **Resource cleanup and error handling:** nothing to check, the change only builds plan nodes.

**Validation.** Engine suite 11,699 passing, and 11,702 in context-strict mode. The logic tests and `order-by-output-column.spec.ts` pass with the store module (415). `lint` and `typecheck` of the engine package and `docs:check` pass. The other workspaces' tests, `test:columns-strict`, `test:repr-strict`, `test:fork-strict` and `yarn bench:gate` were not run in review; the implement stage ran all of these except the bench gate, before the scope change.
