---
description: A `limit`, `offset` or `order by` written inside a parenthesized part of a `union`, `intersect` or `except` is ignored when that part is on the right. When it is on the left it is applied to the whole result. There is no error, and an `insert … select` stores the wrong rows.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/sql-select.md
files:
  - packages/quereus/src/parser/parser.ts   # `parseCompoundTail` (823-846), `parseCompoundOperand` (762-785), `parseQueryExpr` (264-322)
  - packages/quereus/src/planner/building/select-compound.ts   # `buildCompoundSelect`, line 59: the right part's clauses are thrown away
  - packages/quereus/src/planner/nodes/set-operation-node.ts   # `dataArity` (54)
  - packages/quereus/src/planner/mutation/set-op.ts   # `unwrapBranchSelect`, `rightBranchSelect`, `stripLegModifiers`, `flaglessShape`: writes through such a view throw the clauses away too
  - packages/quereus/src/planner/util/set-op-wrapper.ts
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (line 32)
  - packages/quereus/test/logic/09-set_operations.sqllogic
  - packages/quereus/test/logic/93.6-set-op-flagless-write.sqllogic
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: common
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

`a` holds the ids 1, 2, 3 and `b` holds 11, 12, 13.

| Query | Expected | Today |
|---|---|---|
| `select id from a union all (select id from b order by id desc limit 1)` | 1, 2, 3, 13 | 1, 2, 3, 11, 12, 13 |
| `(select id from a order by id limit 1) union all select id from b` | 1, 11, 12, 13 | 1 |

`docs/sql-select.md` says that these clauses bind inside the parentheses. A left part that sorts by a column it does not select fails with `Column not found`. A left part that is itself a compound is already right.

# Why

A `SelectStmt` has one place each for `orderBy`, `limit` and `offset`. On a select that has a `compound` they mean the whole compound.

- **Left.** `parseCompoundTail` hangs the compound on the left select itself, so that select's own clauses become the compound's.
- **Right.** `buildCompoundSelect` removes the clauses from the right select, on the ground that they belong to the compound. But the parser already leaves the trailing clauses of an unparenthesized right part to the compound. So what is removed was written inside parentheses. The exception is a right part that starts with `with`: it takes the trailing clauses of the whole statement, and they are thrown away.

# Direction

- **`parseCompoundTail`:** also wrap the left part as `select * from (<part>) as values_N` when it has its own `orderBy`, `limit` or `offset`. Compound left parts already use this wrapper, and `unwrapToSelect` takes it off again when planning.
- **The same condition should ask for `withClause`.** `(with t as (…) select a from t) union all select a from t` puts the `with` on the whole compound today, so the right part reads the left part's `t` in place of the table `t`. It is the same fault at the same line. Without this, a `with` stays inside its part only when that part also has a `limit`.
- **`parseQueryExpr`:** a parameter that says "unparenthesized part of a compound", passed on to `selectStatement` and `valuesStatementWithOptionalCompound`. `parseCompoundOperand` sets it for a part that starts with `with`. Without it, `A union all with n as (…) select … limit 3` would limit only the right part once its clauses count.
- **`buildCompoundSelect`:** build the right part with its own clauses.
- **`dataArity`:** look below `Sort` and `LimitOffset`. A part with membership columns (`exists left as f`) now has these nodes above its set operation, and without this its flags count as data columns and planning fails.
- **Writes through a set-operation view** throw the same clauses away. Once reads keep them, such a write could change rows the view does not show. A part with its own `limit` or `offset` is therefore not writable: `unsupported-limit` for a view with membership columns, the existing refusal for one without, and `NO` in `view_info` and `column_info`. A part with only `order by` shows every row and stays writable.

# What else changes

- `(select … order by x) union all select …` used to sort the whole result. It now sorts the left part only, which says nothing about the final order. An `order by` for everything goes at the end, without parentheses.
- A limit in the parenthesized start part of a recursive common table expression limits the start rows. Today it caps the whole recursion.
- A `with schema` at the end of an unparenthesized right part that starts with `with` becomes a parse error, as it is for other unparenthesized right parts.

# Stored views

- Saved text still parses and its format does not change.
- **Right-hand form:** the text was saved correctly, so the view returns other rows for the same text. Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line. In `@quereus/store`, which keeps no stamps, such a materialized view keeps its old rows until `refresh materialized view`, or until `bug-the-key-value-store-keeps-view-rows-an-older-engine-computed` is done.
- **Left-hand form:** the text was saved with the clauses already moved to the end. It keeps the wrong meaning until the view is created again. `apply schema` sees a changed definition and does that by itself for a declared schema. The new text holds an alias made from the part's position in its source (`values_<offset>`), as it does today for other wrapped parts, so moving the declaration within its file counts as a change.
- With `withClause` in the condition, the text of a view of that shape changes once in the same way.
- Both belong in the release note. Two peers on different versions return different rows for the same view.

# Not covered

A statement that starts with a parenthesis accepts no `order by` or `limit` after its last part: `(A) union (B) order by 1` is a parse error today and stays one.

# Tests

- `09-set_operations.sqllogic`: the two queries above (both fail today); `offset`; a sort column the part does not select; three parts, each with its own limit; the part's clauses together with the compound's own; a filter above the compound that must not move below the limit; a right part that starts with `with`; a left part whose `with` has the name of a table that the right part reads; a part that is itself a compound, with and without membership columns; `values`; `intersect`, `except` and `diff`; the start rows of a recursion; `insert … select`; a view.
- `93.6-set-op-flagless-write.sqllogic`: a part with a limit, on either side, makes the view read-only and leaves the tables alone; a part with only `order by` stays writable.
- `property.spec.ts`: the same refusal for a view with membership columns, by its reason, and the parsed shape of the left form.
- `emit-roundtrip.spec.ts`: the left form survives writing and reading, and a limit of the whole compound after a right part that starts with `with` stays on the compound.
- A plan with a limited part that has membership columns, and a limited part under `diff` (planned twice, once for each direction), were only read. Run these first.
