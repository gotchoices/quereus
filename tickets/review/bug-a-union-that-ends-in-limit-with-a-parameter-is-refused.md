---
description: The last `order by`, `limit` and `offset` of a `union`, `intersect`, `except` or `diff` used to refuse parameters and columns of an enclosing query; they now accept both, as a simple `select` does.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/planner/scopes/compound-tail.ts   # new `CompoundTailScope`
  - packages/quereus/src/planner/building/select-compound.ts   # `createSetOperationScope` takes the statement's scope
  - packages/quereus/src/planner/building/with.ts   # `buildCommonTableExpr` no longer registers `cte.column`
  - packages/quereus/test/logic/28.1-compound-limit-offset.sqllogic
  - docs/sql-select.md
  - docs/runtime.md
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What changed

- The scope of a compound's trailing clauses holds the output columns and now has a parent: `CompoundTailScope`, which passes everything to the statement's scope except a column or identifier without a table name. Output columns are looked up first, so they still win.
- For an unqualified name, `CompoundTailScope` throws instead of answering "not found". The message says that these clauses see only the output columns and that an enclosing query's column needs its table name. It still starts with `Column not found: <name>`. Throwing is safe because this scope is the last one asked. It decides on the expression node, not on the lookup key, because a quoted column name may contain a `.`.
- The ticket's open question: expression building looks up only `column` nodes (`resolveColumn`); it has no `identifier` case. The scope handles both forms anyway.
- `buildCommonTableExpr` no longer registers `cte.column` names for earlier members. `earlier.x` without a `from` naming `earlier` is refused when the statement is prepared.
- `docs/sql-select.md` has a *Trailing clauses* paragraph under *Set operations*; the scope invariant in `docs/runtime.md` lists the new consumer.

# Tests added

All in `28.1-compound-limit-offset.sqllogic`:

- `limit ? offset ?` on each of the five operators; named parameters; parameters in the operands and at the end together (numbering); parameters in an `order by` expression.
- `c.target` in `order by` and `c.skip` in `offset` of a correlated compound subquery.
- An output column wins over an enclosing column of the same name.
- A bare enclosing column is refused with the new text, both directly and from a subquery inside `order by`.
- An unknown name, and an operand's own column with and without its table name, are refused.
- `e.x` of an earlier `with` member is refused in a compound and in a simple `select`.

# Validation

- `yarn test` in `packages/quereus`: 11655 passing, 23 pending. Lint and `tsc --noEmit` clean.
- Store mode was run only for `28.1` and three `with`-related logic files (pass), not the full store suite.
- With the engine rebuilt: `@quereus/store` 2194, `@quereus/isolation` 512 and `@quereus/sync` 885 passing. The other workspaces were not run.

# Known gaps for the reviewer

- **Enclosing query and first operand read the same table.** In `select (select amount from orders union all select amount from returns order by abs(amount - orders.amount) limit 1) from orders`, `orders.amount` is the enclosing query's column. That follows the rule, but someone who meant the operand's column gets a constant sort key and no error, and the walkers over the parsed statement (`transformScopedQuery`, `expr-scope/walk.ts`) would take it for the first operand's. A one-off run gave correct rows, and after `alter table orders rename column amount to amt` the stored view was rewritten correctly and gave the same rows. A write through a view with such a body was not tried. No test pins this.
- The trailing `limit` / `offset` of a recursive `with` member do not go through this scope: `buildRecursiveCTE` plans them in the body's own scope, as before. A bare enclosing column is therefore still accepted there.
