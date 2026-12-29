---
description: `-5 || 'mm'` gives NULL, because the parser reads it as `-(5 || 'mm')`. `-5 || '0'` gives the number -50 instead of the text '-50', and `'a' || -5` is refused. A view that was written correctly with parentheses is damaged in the same way when it is loaded again.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them, bug-saved-sql-loses-parentheses-that-change-its-meaning
architecture: docs/sql-select.md
files:
  - packages/quereus/src/parser/parser.ts   # `factor` (1756), `unary` (1769), `concatenation` (1781), `collateExpression` (1792)
  - packages/quereus/test/parser.spec.ts, packages/quereus/test/emit-precedence.spec.ts
  - packages/quereus/src/emit/ast-stringify.ts   # `PRECEDENCE`: the levels `sign` and `concat`, and its comment
  - packages/quereus/src/schema/derivation-stamp.ts
  - docs/sql-select.md   # § 4.2
repro: read in the source at v6.4.0. Nothing was run.
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

| Expression | Today | Expected (as in SQLite) |
|---|---|---|
| `-5 \|\| 'mm'` | NULL | `'-5mm'` |
| `-x \|\| ' units'`, x = 5.5 | NULL | `'-5.5 units'` |
| `-5 \|\| '0'` | the number -50 | the text `'-50'` |
| `~5 \|\| ''` | the number -6 | the text `'-6'` |
| `'a' \|\| -5` | refused, "Expected expression" | `'a-5'` |

The first four give no error.

The engine also writes parsed SQL back as text, for saved views and other definitions. `(-x) || ' mm'` was saved as `-x || ' mm'`, which reads back as `-(x || ' mm')`. `'a' || (-x)` was saved as `'a' || -x`, which does not parse.

# Why

`factor()` calls `unary()`, and `unary()` reads its operand through `concatenation()`. So a sign or `~` takes the whole `||` chain as its operand, and an operand inside the chain cannot begin with a sign.

# Expected

A sign binds more tightly than `||`, as in SQLite.

# Direction

Swap the two levels in the parser:

- `factor()` calls `concatenation()`.
- `concatenation()` calls `unary()` for each operand.
- `unary()` falls through to `collateExpression()`.

The emitter follows from `bug-saved-sql-loses-parentheses-that-change-its-meaning`, which writes `(-x) || y` with its parentheses. That ticket goes first. An engine without this change then also reads the new text correctly.

The emitter has a table of binding levels, `PRECEDENCE` in `emit/ast-stringify.ts`, whose comment asks for the same order as the parser. Here the two should differ on purpose: **leave `sign` below `concat` in the table.** Swapping them makes the emitter write `(-x) || y` as `-x || y`, which an older version reads as `-(x || y)`. Without the swap the text is right for both parser orders, because a sign on an operand of `||` and a `||` under a sign both keep their parentheses. Say this in the table's comment, or the next reader will "correct" it.

`docs/sql-select.md` § 4.2 states the order.

# What it means for saved databases

The layout of stored data and messages does not change. Every saved definition that opened before still parses. Some saved text means something else:

- A saved `-x || 'mm'` can only have come from `(-x) || 'mm'`. It has that meaning again.
- A saved `'a' || -x` failed at reopen. It parses now.
- A definition typed as `-x || 'mm'` was saved as `-(x || 'mm')`. It keeps the old meaning until it is created again. A schema that is declared again with `-x || 'mm'` differs from it, and the comparison reports a change. That is right.
- An older version still misreads `-x || 'mm'` in text it receives.
- A materialized view with `(-x) || 'mm'` in its body has stored wrong rows from its first fill, because a fill runs the emitted text.

**Raises `BUILTIN_SEMANTICS_EDITION`** if no change since the last release did, and adds its name to the history line. Without it the stamp would match, since the text of the body is the same in both versions, and the wrong rows would be used again.

Not repaired: values of a stored generated column that an older version computed after misreading its saved definition. View rows in `@quereus/store` are filled again only once `bug-the-key-value-store-keeps-view-rows-an-older-engine-computed` has landed.

# Edge cases

- Stacked signs still work: `~-5`, `- -5`.
- `-(5 || '0')` is still the number -50.
- `2 * -5 || 0` is `2 * ((-5) || 0)`. It was `2 * (-(5 || 0))`.
- `5 || 0 - 1` is still `(5 || 0) - 1`.
- `-x collate nocase` is still `-(x collate nocase)`.
- `not` before an expression is a separate, lower level and does not change.

# Tests

- `test/parser.spec.ts`: the shape for `-`, `+` and `~` on the first and on a later operand, and the edge cases above.
- `test/emit-precedence.spec.ts`: parse, write, parse again. Expect the parentheses that the emitter ticket writes.
- `test/logic/03-expressions.sqllogic`: the table above, with the type of each result. Four rows fail today, the fifth does not parse.
- `test/derivation-stamp.spec.ts`: rows stored under the edition before the current one are computed again on reopen. Write it as "current minus one".

# Not verified

- That no test expects the old reading. A search found none.
