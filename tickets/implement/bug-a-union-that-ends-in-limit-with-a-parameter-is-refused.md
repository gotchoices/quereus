---
description: `select id from a union all select id from b order by id limit ?` is refused with "? isn't a parameter". The last `order by`, `limit` and `offset` of a `union`, `intersect`, `except` or `diff` cannot use a parameter or a column of an enclosing query. The same clauses work on a simple `select`.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/planner/building/select-compound.ts   # `buildCompoundSelect`; `createSetOperationScope` (139) makes a `RegisteredScope` without a parent
  - packages/quereus/src/planner/building/with.ts   # `buildCommonTableExpr` (131-145) registers the columns of earlier members as `cte.column`
  - packages/quereus/src/planner/mutation/set-op.ts   # `viewColScope` already builds the same scope with a parent
  - packages/quereus/test/logic/28.1-compound-limit-offset.sqllogic
  - docs/sql-select.md
repro: shown by a run on v6.3.0 (sync: the v6.4.0 source). The cause was read in the source at v6.4.0.
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

```sql
select id from orders union all select id from returns order by id limit ? offset ?;
-- ? isn't a parameter

select (select amount from orders union all select amount from returns
        order by abs(amount - c.target) limit 1) from customers c;
-- c.target isn't a column
```

Parameters inside the operands work. No wrong rows are returned; the statement does not prepare. Until this lands, wrap the query: `select * from (<compound>) s order by id limit ?`.

# Why

The last clauses are planned in a scope that holds the output columns and has no parent. It replaces the statement's scope, so a lookup stops there and never reaches the parameters or an enclosing query.

# Expected

A parameter, and a column of an enclosing query written with its table name, work in the last clauses as they do in a simple `select`.

# Direction

**1. Give the scope a parent.** `createSetOperationScope` takes the statement's scope (`contextWithCTEs.scope`) and passes it to `RegisteredScope`. Its own names are looked up first, so output columns still win.

**2. An unqualified column name that is not an output column stays refused.** Put a small scope between the two that answers "not found" for a column or identifier without a table name and passes everything else on. The error says that the last clauses of a compound see the output columns, and that a column of an enclosing query has to be written with its table name. Two reasons:

- `order by target`, where `target` is a column of the outer query, would sort by a constant and say nothing. Today it is an error.
- Three walkers over the parsed statement treat these clauses as if they saw the first operand's tables: `transformScopedQuery` (`planner/mutation/scope-transform.ts`), the walk in `schema/expr-scope/walk.ts`, and the column rename. A bare outer name that also exists in the first operand would be read as local by them and as outer by the planner. Requiring the table name keeps them in agreement.

**3. Remove the `cte.column` names in `buildCommonTableExpr`.** They point to attributes that no `from` publishes. With a parent in place a compound in a later member could reach them: `with e as (…), u as (select x from e union select x from f order by e.x limit 1) …` would plan and then fail with "No row context found", or sort by whatever row the body gave last. `buildWithContext` dropped the same registration earlier. A member named in a `from` is not affected, because `buildFrom` publishes its columns.

# Edge cases

- Parameters are numbered in the order of the text, so those in the operands and those at the end do not mix.
- A column of one operand's own table is still not visible at the end.
- In a later member, `earlier.x` without a `from` that names `earlier` is now refused in a simple `select` too. Before, it planned against attributes nothing publishes.
- `limit` and `offset` keep the checks of `buildRowCountExpression`.

# Formats

Nothing stored changes. A statement that was refused now runs; no other result changes. `BUILTIN_SEMANTICS_EDITION` does not rise.

# Tests

In `28.1-compound-limit-offset.sqllogic`:

- `limit ?` and `offset ?` on each of the five operators; named parameters; parameters in the operands and at the end together; a parameter inside an `order by` expression. All fail today.
- `c.target` in `order by` and in `offset` of a compound subquery.
- An output column wins over a column of the outer query with the same name.
- `order by target` without the table name is refused, with the text that says what to write.
- An unknown name, and a column of an operand's own table, are refused.
- A column of an earlier member that one operand reads is refused.

`docs/sql-select.md` says what the last clauses may name.

# Related

`bug-view-write-capture-cannot-resolve-statement-parameters` (fix) has the same message from another place. `bug-limit-inside-a-part-of-a-union-is-ignored-or-applied-to-the-whole` changes how `limit` inside an operand is read; the two touch the same function and can land in either order.

# Not verified

- That the scope between the two sees both a bare column and a bare identifier in the same form. Check what the lookup receives for each.
