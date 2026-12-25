---
description: When the engine writes an expression back out as SQL text, it leaves out parentheses that matter. After a reopen a check rule can accept what it refused and refuse what it accepted, a computed column can give other numbers, or the table can be missing with only a logged warning.
architecture: docs/architecture.md
files:
  - packages/quereus/src/emit/ast-stringify.ts   # `binary` and `unary` (lines 219-241), `in`, `between`, `collate` (272-293), `unaryBodyNeedsParens`, `BINARY_OPERATOR_PRECEDENCE`, `needsParens` (337-376)
  - packages/quereus/src/parser/parser.ts   # `logicalXorOr` down to `primary` (lines 1456-1870): the levels the emitter has to match
  - packages/quereus/src/planner/building/function-call.ts   # `findMatchingAggregate` (line 57) compares the same text
  - packages/quereus/src/planner/building/select-aggregates.ts   # grouping keys and repeated aggregates compare the same text
  - packages/quereus/test/emit-precedence.spec.ts
  - packages/quereus/test/emit-roundtrip-property.spec.ts
  - packages/quereus-store/test/table-declaration-reopen.spec.ts
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: common
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table tasks (
  id integer primary key,
  done boolean not null,
  completed_at text null,
  constraint done_has_date check (done = (completed_at is not null))
) using store;
```

The rule works until the database is closed. Its saved text is `check (done = completed_at is not null)`, which reads back as `(done = completed_at) is not null`. After a reopen `insert into tasks values (1, false, '2026-01-01')` is accepted and `(2, false, null)` is refused.

| Written | Saved as | Read back as |
|---|---|---|
| `(a is null) = (b is null)` | `a is null = b is null` | does not parse: the table is not loaded, its rows stay in storage |
| `2 * (qty % 3)` | `2 * qty % 3` | `(2 * qty) % 3` |
| `(a or b) in (1, 0)` | `a or b in (1, 0)` | `a or (b in (1, 0))` |
| `a or (b xor c)` | `a or b xor c` | `(a or b) xor c` |
| `-(-a)` | `--a` | a comment |

# Why

The parser keeps no node for grouping parentheses, so the emitter has to decide where to write them. It does so only for a binary operator inside a binary or unary one:

- `needsParens` answers false for every operand that is not a binary operator: `is null`, `not`, `in`, `between`, `collate`, a sign.
- `in`, `between` and `collate` never put parentheses around their own operands.
- On the right of an operator of the same level it looks only at the outer operator. `*` is in the associative list, so `a * (b % c)` and `a * (b / c)` lose theirs.

The same text is used in more places than saved definitions:

- A materialized view is filled by running its emitted body, and an assertion and an added constraint are checked by running emitted text. These are wrong at once, without a reopen.
- Two aggregates, or a grouping key and a later spelling of it, are the same when their texts are equal. `select sum(a * (b % c)), sum(a * b % c) from t` therefore computes one sum and shows it twice when either one is inside another function.
- A program that parses a statement, changes it and runs `astToString` of the result runs a different statement.

# Expected

`parse(text(ast))` gives `ast` for every expression the parser can produce.

# Direction

All code changes fit in `ast-stringify.ts`.

- One table of levels, one for each level of the parser, loosest first: `or`/`xor`; `and`; prefix `not`; postfix `is …`; equality; comparison with `in`, `between`, `like`, `glob`, `match`, `regexp`; `+ -`; `* / %`; prefix sign and `~`; `||`; `collate`; primary. A comment at the table and one in the parser say that they must stay in step.
- `expressionPrecedence(expr)` gives the level of any expression, and `operandToString(expr, minimum)` adds parentheses when the operand binds looser than its place accepts. The five cases above use it.
- The left operand of a binary operator needs the operator's own level, the right operand one more. The exception is a chain of one operator out of `and`, `or`, `xor`, `||`. Because `or` and `xor` share a level, the whole left edge of the right operand must be that operator: `a or ((b xor c) or d)` keeps its outer pair.
- `+` and `*` leave the associative list. `a + (b + c)` can round differently from `(a + b) + c`, and adding months to a date one after the other can end on another day.
- `in` and `between` take a left operand of comparison level; the bounds of `between` are `+ -` level. `collate` takes a primary. A postfix `is` needs an operand one level tighter than itself, because `a is null is null` does not parse.
- A binary operand of a unary operator always gets parentheses, needed or not, as today. `(-x) || y` gets them too. So neither `-(x || y)` nor `(-x) || y` depends on which of the sign and `||` binds tighter, and a later change of that order in the parser finds no ambiguous saved text from this version on.
- Two signs in a row are written with a space: `- -a`. A negative number literal that code built counts as a sign.
- `<>` gets the level of `!=`: the parser stores `!=`, the planner builds `<>`.

# What changes in existing databases

- The storage layout does not change and old text still opens. The text changes only for affected expressions, and an older version reads the new text correctly. An older version that saves the definition again writes it wrongly again.
- **Text that was already saved wrongly stays wrong.** The parentheses are gone and nothing can tell. The rule, column or view has to be declared again. This belongs in the release note, with the kinds of expression from the table above.
- `apply schema` compares the declared text with the text of the catalog. An affected check, view or index is dropped and created once. A generated expression is not compared, so its column has to be created again by hand.
- Two peers on different versions can report different text for the same affected definition.
- A result column without an alias is named after its expression, so some names change: `- -1` for `--1`, `a = (b is null)` for `a = b is null`.
- `BUILTIN_SEMANTICS_EDITION` need not rise for this change. A derivation stamp holds the text of the body, its sources and its source views, so the stamp of an affected view stops matching by itself.

# Tests

- `emit-precedence.spec.ts`: compare syntax trees, not strings. `a = b is null` prints the same text before and after a regrouping, so today's string comparison misses it. One case for each kind of operand, for the dropped right-hand parentheses, for stacked signs and for `<>`.
- `emit-roundtrip-property.spec.ts`: random nested expressions over every operator survive writing and reading.
- `table-declaration-reopen.spec.ts`: the check above, `check ((a is null) = (b is null))`, and `g integer generated always as (2 * (qty % 3)) stored`, each across a reopen. The first one accepts and refuses the wrong rows today.
- `51-materialized-views.sqllogic`: a materialized view whose body has `a * (b % c)` holds the rows of the plain select.
- `07.3-group-by-extras.sqllogic`: `coalesce(sum(a * (b % c)), 0)` beside `coalesce(sum(a * b % c), 0)` gives two different sums.
- `03-expressions.sqllogic`: the column named `--1` is now `- -1`.

# Not included

Reading generated text back before it is saved, and refusing it when it differs, would catch the next fault of this kind. It adds a parse to every schema write. The property test covers the same ground.
