---
description: When the engine wrote an expression back out as SQL text, it left out parentheses that matter, so a saved check rule, computed column or view could mean something else after a reopen. The text now keeps every parenthesis the meaning needs.
architecture: docs/architecture.md
files:
  - packages/quereus/src/emit/ast-stringify.ts   # `PRECEDENCE` down to `isPlusOrMinus`; the `binary`, `unary`, `in`, `between`, `collate` cases of `expressionToString`
  - packages/quereus/src/parser/parser.ts   # comment on `expression()` only
  - packages/quereus/test/emit-precedence.spec.ts
  - packages/quereus/test/emit-roundtrip-property.spec.ts
  - packages/quereus-store/test/table-declaration-reopen.spec.ts
  - packages/quereus/test/logic/03-expressions.sqllogic
  - packages/quereus/test/logic/07.3-group-by-extras.sqllogic
  - packages/quereus/test/logic/51-materialized-views.sqllogic
  - docs/architecture.md   # AST Round-Trip bullet
---

# What was built

The parser keeps no node for grouping parentheses, so `ast-stringify.ts` decides where to write them. It now has one table, `PRECEDENCE`, with one level for each method of the parser's expression chain. `operandToString(expr, minimum)` adds parentheses when an operand binds looser than its place accepts. Binary and unary operators, `in`, `between` and `collate` all go through it.

Choices that do not follow from the table:

- A right-nested chain of one operator out of `and`, `or`, `xor`, `||` is written flat and comes back grouped to the left. This is the only grouping that is not kept.
- `+` and `*` are not treated as associative: `a + (b + c)` keeps its parentheses.
- A binary operand of a unary operator always gets parentheses.
- Two signs in a row are written with a space (`- -a`), since `--` starts a comment.

Text that an earlier version already saved wrongly stays wrong. `.release-notes.pending.md` (git-ignored) lists the forms that have to be declared again.

## Review findings

**Checked**

- The level table against every method of the parser's expression chain, `expression()` to `primary()`.
- Each place that writes an expression without its own parentheses: `default`, `set default`, window frame bounds, `order by`, index columns, `limit`, `pragma`. The parser reads a full expression in all of them except `pragma`, which takes only a simple value. The table text generator writes `collate` before `default`, so a default cannot absorb the column's collation.
- About 30 hand-written forms the property test does not generate: `in (select …)`, `exists`, parameters, window functions, `->` and `->>`, stacked signs. All round-trip.
- Every caller of `expressionToString`. The plan nodes' own `toString()` also omits parentheses, but it is used only for display.
- Long `or` chains. The emitter handles 6,000 terms of `a = 1`; the previous one handled 7,000. Running such a query already overflows the stack between 1,000 and 2,000 terms, before emission matters. The query overflow was there before this change.
- Docs: `docs/architecture.md` is right, and `docs/sql-select.md` § 4.2 lists operators without a binding order, so nothing there was out of date.

**Fixed in this pass (minor)**

- A folded `-0.0` literal prints a minus sign but is not below zero, so a sign before it gave `--0.0`, which is a comment. The check now looks at the printed text (`printsWithMinus`). Only code can build this tree; I found no SQL that reaches it. One assertion added.
- The header comment of `ast-stringify.ts` promised that everything survives; it now names the flattened chains as the exception.
- One older case in `emit-precedence.spec.ts` had a comment that argued with itself and did not test the form in its title. It now does.

**Corrected handoff claim**

- The handoff said that `bug-a-minus-sign-before-a-joined-text-negates-the-whole-text` has to swap `sign` and `concat` in `PRECEDENCE`. It should not. The swap would write `(-x) || y` as `-x || y`, which older versions misread, against that ticket's own requirement. Without the swap the text is right for both parser orders. I added this and the file to that ticket.

**Major findings / new tickets:** none. The class of defect is covered by the property test, which nests every operator the parser produces in every other.

**Tripwires:** none added. The one standing condition, that the table and the parser change together, is already stated in both files and checked by the property test.

**Left as is**

- `+-a` becomes `+ -a` although the old text was right. The original ticket asked for a space between any two signs.
- `glob`, `match` and `regexp` have no infix form in the parser, so a code-built node with one still gives text that does not parse. This was so before.

**Validation**

- Passed: `packages/quereus` lint, build and full test suite (11,584 passing), the test suites of all other packages, and `docs:check`.
- Store mode: ran only the logic files this change can affect (expressions, group by, checks, generated columns, views, indexes, assertions): 98 passing, 2 pending.
- Not run: the bundled app builds and the four strict test modes (`fork`, `context`, `repr`, `columns`).
