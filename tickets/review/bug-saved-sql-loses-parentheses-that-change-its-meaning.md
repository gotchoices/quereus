---
description: When the engine wrote an expression back out as SQL text, it left out parentheses that matter, so a saved check rule, computed column or view could mean something else after a reopen. The text now keeps every parenthesis the meaning needs.
architecture: docs/architecture.md
files:
  - packages/quereus/src/emit/ast-stringify.ts   # `PRECEDENCE` down to `isPlusOrMinus`; the `binary`, `unary`, `in`, `between`, `collate` cases of `expressionToString`
  - packages/quereus/src/parser/parser.ts   # comment on `expression()` only
  - packages/quereus/test/emit-precedence.spec.ts
  - packages/quereus/test/emit-roundtrip-property.spec.ts   # `nestedExprArb`, `leftAssociateChains`, `checkExpressionRoundTrip`
  - packages/quereus-store/test/table-declaration-reopen.spec.ts
  - packages/quereus/test/logic/03-expressions.sqllogic
  - packages/quereus/test/logic/07.3-group-by-extras.sqllogic
  - packages/quereus/test/logic/51-materialized-views.sqllogic
  - docs/architecture.md   # AST Round-Trip bullet
difficulty: medium
---

# What changed

The parser keeps no node for grouping parentheses, so the emitter decides where to write them. It did so only for a binary operator inside a binary or unary one, and looked only at the outer operator of a right operand of the same level.

`ast-stringify.ts` now has one table, `PRECEDENCE`, with one level for each method of the parser's expression chain. `expressionPrecedence(expr)` gives the level of any expression, and `operandToString(expr, minimum)` adds parentheses when the operand binds looser than its place accepts. Binary, unary, `in`, `between` and `collate` all go through it. The table and `expression()` in the parser each carry a comment that they must change together.

Rules that are choices rather than consequences of the table, all from the ticket:

- A right-nested chain of one operator out of `and`, `or`, `xor`, `||` is written without parentheses (`continuesChain`). `a or ((b xor c) or d)` keeps its outer pair, because `or` and `xor` share a level.
- `+` and `*` are no longer treated as associative, so `a + (b + c)` keeps its parentheses.
- A binary operand of a unary operator always gets parentheses, needed or not.
- Two signs in a row are written with a space (`- -a`, and also `+ -a` and `- +a`). `~-a` is unchanged.
- A negative number literal built by code counts as a sign. `<>` has the level of `!=` and is still written `<>`.

# How to check it

- Save `check (done = (completed_at is not null))`, `check ((a is null) = (b is null))` or `generated always as (2 * (qty % 3)) stored` in a `using store` table, reopen, and insert.
- `select coalesce(sum(a * (b % c)), 0), coalesce(sum(a * b % c), 0) from t` gives two different sums.
- `parse(text(ast))` gives `ast` back, except that a right-nested chain of `and`, `or`, `xor` or `||` comes back grouped to the left.

# Tests added

| Test | What it verifies |
|---|---|
| `emit-precedence.spec.ts`, `roundTrip` helper | Now compares syntax trees instead of strings, for the existing cases too |
| `emit-precedence.spec.ts`, "emits exactly the parentheses the grouping needs" | Each kind of operand, prefix signs, and right operands of the same level: the tree survives, and the text has no unneeded parentheses |
| `emit-precedence.spec.ts`, "chains of one associative operator" | Flattening, and the `or`/`xor` exception |
| `emit-precedence.spec.ts`, "nodes only code builds" | `<>` and negative literals |
| `emit-roundtrip-property.spec.ts`, "nested expressions over every operator keep their grouping" | 1,000 random expressions, compared after regrouping chains to the left on both sides |
| `table-declaration-reopen.spec.ts`, three cases | The two checks and the generated column across a reopen |
| `51-materialized-views.sqllogic` | A view body with `a * (b % c)` holds the rows of the plain select |
| `07.3-group-by-extras.sqllogic` | The two sums stay separate |
| `03-expressions.sqllogic` | Changed expectation: the column `--1` is now `- -1` |

Before the fix, 31 cases in the two emitter specs and all three reopen cases failed. I did not run the two new sqllogic cases against the old emitter.

# Results

- Passed: the full `packages/quereus` suite in memory mode and in store mode, the tests of all other packages, `packages/quereus` lint, `@quereus/store` typecheck, and `docs:check`. The quereus and store-mode suites were run as split mocha calls, not through `yarn test`; the same spec files were covered.
- A throwaway script compared the previous emitter with this one over 269,640 random expressions. The new text always parsed back to the same tree (chains regrouped). Wherever the old text was already right, the new text was identical, apart from the space between two signs.

# Known gaps

- Not run: `yarn build` for the bundled apps (only `packages/quereus` was rebuilt) and the four strict test modes (`fork`, `context`, `repr`, `columns`).
- The text of `+-a` becomes `+ -a` although the old text was right. The ticket asks for the space between any two signs; only `--` needs it.
- `glob`, `match` and `regexp` are in the table, but the parser has no infix form for them, so a node built by code with one of those operators still gives text that does not parse. This was so before.
- The property test does not generate window functions, parameters, `exists` or `in (select …)`. These delimit their own operands, so grouping cannot be lost inside them.
- `bug-a-minus-sign-before-a-joined-text-negates-the-whole-text` (in `implement/`) will swap the levels of the sign and `||`. It has to swap `sign` and `concat` in `PRECEDENCE` in the same change. Text saved from this version on reads the same under either order.

# Release note

The entry is in `.release-notes.pending.md` (git-ignored, so it is not in the commit). It lists the forms whose saved text stays wrong and has to be declared again. Every example it lists was checked against the old emitter; `(a in (1, 2)) = b` and `(a between 1 and 2) = b` were never affected.
