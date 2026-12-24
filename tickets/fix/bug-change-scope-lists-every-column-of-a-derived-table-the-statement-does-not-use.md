---
description: Asked what a statement reads, the engine lists every column that a view works with inside, even those that nothing the statement returns depends on. An application that uses the answer to decide what a reader may see then hides a whole record because of one private note.
architecture: docs/change-scope.md
files:
  - packages/quereus/src/planner/analysis/change-scope.ts   # `collectColumnReads`: visits every `ColumnReferenceNode` in the plan; `buildColumnSet`: no column read becomes `'all'`
  - packages/quereus/src/planner/rules/retrieve/rule-projection-pruning.ts   # fires only when a Project's source is itself a Project
  - packages/quereus/src/core/statement.ts   # `getAnalysisPlan`, the plan both read
  - docs/change-scope.md   # § *Known imprecisions*, which does not list this one
repro: run on v6.3.0, 2026-12-24. The source was read at v6.4.0, where both files have the same code; 6.4.0 was not run.
---

Filed from the SiteCAD board (SiteCAD ticket `bug-one-hidden-fact-hides-every-column-of-a-status-view`, 2026-12-24).

# Reproduction

```sql
create table T (id integer primary key, name text, secret text null);
create view V as select s.name as name, s.secret as secret from (select t.id as id, t.name as name, t.secret as secret from T t) s;
```

`getChangeScope()` of `select name from V` lists `id, name, secret` of `T`. Only `name` is needed.

The answer is sound, as docs/change-scope.md promises. It is wider than it has to be, and the document does not say so.

# Why

`query_plan` of that statement is Project (`name`), Project (the view's columns), **Alias `s`**, Project (the derived table's columns), Alias `t`, the scan. `ruleProjectionPruning` narrows the view's projection, then stops, because the next projection's source is the alias and not a projection. The derived table keeps all its columns, and `collectColumnReads` counts each reference in them.

The same happens under a filter, an aggregate and a `union all`, where no rule prunes columns.

# Expected

A column is listed when the statement's result can depend on it: through the expressions of the columns it returns, or because it decides which rows there are or in what order. A column of a derived table that nothing above uses is not listed. An unsure case keeps listing more.

# A way that was tried

A walk in `collectColumnReads` from the statement's output attributes back to what defines them, with no change to the optimizer:

- A projection's column needs its expression, an aggregate's column needs its aggregate expression, and a `union all`'s column needs the column at the same position in each branch.
- Filter predicates, join conditions, sort terms and group keys always count, and so does everything in a subquery inside a counted expression.
- Any other relational node (distinct, a deduplicating set operation, a window, a CTE) keeps every column of what is under it.

Written outside the engine as a stand-in, about 60 lines: `demand.mts` in SiteCAD's `team/data/ag-use-case-figures/hidden-columns/`. Results on 6.3.0:

- 21 small statements: the 9 shapes above and their combinations narrow to what is needed. The 12 in which the column must stay (filter, join, outer join, order with limit, group key, having, exists, distinct, `union`, the right side of a `union all`, window, CTE) all keep it.
- SiteCAD's library views, unions of up to four branches grouped and wrapped twice: one goes from 44 of 44 columns counted as reading a marked one to 13, others from 22 to 2, 16 to 2, 26 to 1, 13 to 2.
- A check by another route: seven of those views were filled with rows, every marked cell was set to null, and the views read again. No column changed that the walk had not listed.

# To settle

- **A table that is needed for its rows only.** Once unused columns drop out, a table can be left with no column read, as the second branch of a union can. `buildColumnSet` turns that into `'all'`, which is right for `count(*)` as documented, but would undo the narrowing here. An empty set, or the table's key columns, would say it better. SiteCAD's live queries already read an empty set as the whole row, so neither would cost it a wake-up.
- **A left join on the other side's whole key**, with none of that side's columns used, cannot change the rows. Its condition counts in the walk above. Leaving it out would narrow two more of SiteCAD's views; they can also be rewritten, so this is optional.
- **Row bindings.** Only the column list should narrow. A table's `scope` and the list of tables stay as they are.
- **Write scope** reads a write's inputs through the same `analyzeReads`. Decide whether it narrows too.
- **Pruning at run time** is a separate question: letting `ruleProjectionPruning` see through an alias might also spare work when the statement runs. Not measured, and not needed for this.
