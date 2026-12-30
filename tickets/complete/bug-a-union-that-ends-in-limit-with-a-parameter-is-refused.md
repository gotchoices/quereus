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

- `limit ? offset ?` on `union all`, `union` and `diff`; named parameters; parameters in the operands and at the end together (numbering); parameters in an `order by` expression.
- `c.target` in `order by` and `c.skip` in `offset` of a correlated compound subquery.
- An output column wins over an enclosing column of the same name.
- A bare enclosing column is refused with the new text, both directly and from a subquery inside `order by`.
- An unknown name, and an operand's own column with and without its table name, are refused.
- `e.x` of an earlier `with` member is refused in a compound and in a simple `select`.

# Validation

- `yarn test` in `packages/quereus`: 11655 passing, 23 pending. Lint and `tsc --noEmit` clean.
- Store mode was run only for `28.1` and three `with`-related logic files (pass), not the full store suite.
- With the engine rebuilt: `@quereus/store` 2194, `@quereus/isolation` 512 and `@quereus/sync` 885 passing. The other workspaces were not run.

# Known limits

- An enclosing query and the first operand may read the same table. `orders.amount` in the trailing clauses is then the enclosing query's column. Reads and column renames handle it; a write through a view with such a body is refused (see the findings).
- The `limit` / `offset` of a recursive `with` member are planned in the body's own scope, so a bare enclosing column is accepted there, as in a simple `select`.

## Review findings

**Checked**

- The implement diff first, then every scope class and `resolve.ts`. Throwing from `CompoundTailScope` is safe: nothing looks a column up speculatively, and every combined scope asks the enclosing one last. Parameters are numbered by the parser in text order, so planning order does not matter.
- About 30 one-off queries (not kept): correlated trailing clauses under `lateral`, nested subqueries and grouped subqueries; nested compounds with their own parameters; recursive members; quoted and schema-qualified names; a `values` first operand; views with such bodies, read, written through, and after renaming the table or column they name.
- The removal of the `cte.column` names in `buildCommonTableExpr`: earlier members still resolve through `cteNodes`, and the suite is green.
- Docs: `sql-select.md` and `runtime.md`.

**Found and fixed here**

- `docs/sql-select.md` said that `limit` and `offset` may name an output column. They cannot: they are read before any row. Corrected, and the exception for recursive members is now stated.
- Tests: the `intersect` and `except` parameter cases were cut. All operators share the one code path; `diff` stays because it is expanded differently.

**Found, added to an open ticket**

- The gap named by the implementer is a real fault, but a loud one: `update` and `delete` through a view fail with `orders.amount isn't a column` when the first operand reads the view's own table, and nothing is stored. `transformScopedQuery` rewrites the trailing clauses as if they saw the first operand's tables. `bug-a-write-through-a-view-drops-a-row-or-ignores-a-sort` (backlog) already owns that place, so the case was added there with a reproduction.

**Found, left alone**

- `limit id`, with `id` an output column or a column of the query's own table, fails at run time with the internal text `No row context found for column id`. A simple `select` does the same, so it is not from this change. The query is invalid either way; only the message is poor. No ticket.

**Major:** none; no defect was found in the changed code. **Tripwires:** none new; the `NOTE:` in `schema/expr-scope/walk.ts` already records the same first-operand assumption there.

**Run after the review's edits:** engine tests 11,655 passing, 23 pending; full `test:store` 11,648 passing, 30 pending (the implementer had run only four files in that mode); engine lint and `docs:check` pass. Other packages were not run again: the review changed no source file.
