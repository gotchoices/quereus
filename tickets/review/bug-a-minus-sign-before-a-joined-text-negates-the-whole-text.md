---
description: A minus sign (or `+`, `~`) in front of a joined text used to apply to the whole joined text, so `-5 || 'mm'` gave NULL. It now applies only to the value right after it, as in SQLite, and a signed value may also follow `||`.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/parser/parser.ts   # `factor`, `concatenation`, `unary`; comment on `expression`
  - packages/quereus/src/emit/ast-stringify.ts   # comments of `PRECEDENCE` and `unaryOperandToString` only
  - packages/quereus/src/schema/derivation-stamp.ts   # history line
  - docs/sql-select.md   # § 4.2
  - packages/quereus/test/parser.spec.ts, packages/quereus/test/emit-precedence.spec.ts, packages/quereus/test/logic/03-expressions.sqllogic
repro: verified after the change only; the old results were read from the source, not run
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

# What changed

- **Parser:** `factor()` → `concatenation()` → `unary()` → `collateExpression()`. Before, `unary()` stood above `concatenation()`.
- **Emitter:** no change in behaviour. `PRECEDENCE` keeps `sign` below `concat`, which is on purpose the reverse of the parser, so a sign on an operand of `||` is written in parentheses and versions up to 6.4.0 read the text alike. The comments there and on the parser's `expression()` say so. The comment of `unaryOperandToString` said its parentheses were redundant; they are now needed for `-(x || y)`, and it says that.
- **`BUILTIN_SEMANTICS_EDITION`:** stays 2. v6.4.0 has 1, so it was already raised for this release; this ticket's name is added to the history line of 2.
- **Docs:** § 4.2 had no precedence order. It now has a full list, from the parser's methods, and a sentence with examples at `||`.

# Tests added

| Test | Verifies |
|---|---|
| `parser.spec.ts`: `-`, `+`, `~` tighter than `\|\|` on every operand | shape for the first and a later operand |
| `parser.spec.ts`: `2 * -5 \|\| 0` | `2 * ((-5) \|\| 0)` |
| `parser.spec.ts`: `5 \|\| 0 - 1` | still `(5 \|\| 0) - 1` |
| `parser.spec.ts`: `-x collate nocase` | the sign still takes the collated operand |
| `emit-precedence.spec.ts`: "writes parentheses the source did not have" | `-a \|\| b` is written `(-a) \|\| b`; `a \|\| -b \|\| ~c` likewise; fails if someone swaps the emitter's levels |
| `03-expressions.sqllogic` | the ticket's five expressions, and `-(5 \|\| '0')` = -50. Text against number is told apart by the JSON value |

Not added, because it exists: stacked signs (`parser.spec.ts`), `-(a || b)` (`emit-precedence.spec.ts`), and "rows of the edition before the current one are computed again" (`derivation-stamp.spec.ts`, already written as current minus one).

# Validation

Build and lint of `packages/quereus` pass. The tests of every workspace pass (`packages/quereus`: 11644 passing, 23 pending). No existing test had to change, so none expected the old reading.

# Known gaps

- `yarn test:store` and the `typecheck` scripts of the other packages were not run.
- The new tests were not run against the old parser.
- No test covers the ticket's claim that a schema declared again with `-x || 'mm'` is reported as changed against a saved `-(x || 'mm')`. It follows from the two trees now being different.
- Not repaired, as the ticket accepts: values of a stored generated column that an older version computed after misreading its saved definition.
- § 4.2 still lists `glob` as an operator, but the parser's comparison level accepts only `like`. The new precedence list leaves `glob` out. Not caused by this ticket.
