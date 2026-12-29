---
description: A minus sign (or `+`, `~`) in front of a joined text used to apply to the whole joined text, so `-5 || 'mm'` gave NULL. It now applies only to the value right after it, as in SQLite, and a signed value may also follow `||`.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/parser/parser.ts   # `factor`, `concatenation`, `unary`
  - packages/quereus/src/emit/ast-stringify.ts   # comments of `PRECEDENCE` and `unaryOperandToString`
  - packages/quereus/src/schema/derivation-stamp.ts   # history line
  - docs/sql-select.md   # § 4.2
  - docs/sql.md   # grammar of `expr`
  - packages/quereus/test/parser.spec.ts, packages/quereus/test/emit-precedence.spec.ts, packages/quereus/test/logic/03-expressions.sqllogic
---

# What was built

- **Parser:** a prefix sign or `~` binds tighter than `||`. `-5 || 'mm'` is `'-5mm'`, and `'a' || -5` parses.
- **Emitter:** output is unchanged. It writes a sign on an operand of `||` in parentheses, so versions up to 6.4.0 read saved definitions the same way.
- **`BUILTIN_SEMANTICS_EDITION`:** stays 2, already raised for this release. Derived rows saved under edition 1 are computed again.
- **Docs:** § 4.2 of `sql-select.md` lists the precedence of all operators.

Accepted limit: values of a stored generated column that an older version computed after misreading its saved definition are not repaired.

## Review findings

**Checked**

- Implement diff, and every binding level in the parser against the new precedence list: they agree.
- Emitter against parser: 2472 generated expression trees (signs, `~`, `collate`, `||`, `*`, `+`) were written and parsed again with a throwaway script. All kept their meaning; the only change of shape is the intended regrouping of `||` chains.
- Negative number literals built by code: written `(-5) || 'x'`, `'x' || (-5)` and `- -5`, all read correctly.
- Edge cases run by hand: stacked signs, `-null || 'x'`, `->` and `->>` before `||`, `2 * -5 || 0`, `1 - -2 || '0'`. All as the precedence list says.
- Tests: each new one pins a distinct reading. None cut, none added.
- Resource cleanup, error handling, performance and type safety: nothing to find; the change only reorders two parser methods.

**Fixed in this pass (docs only)**

- § 4.2 listed `glob` as an operator; the parser rejects it. It now points to the function `glob(pattern, X)`.
- The precedence list did not mention `not like`, `not in` and `not between`. Added.
- The grammar in `docs/sql.md` listed forms the parser rejects: `glob`, `regexp`, `like … escape`, `in table_name`, `is <expr>`, and `<<`, `>>`, `&`, `|`. Removed, and the grammar links to the precedence list. All were run and refused except the four bitwise operators, which § 4.2 already says are not implemented.

**Major findings:** none, so no tickets filed.

**Tripwires:** none. The one hazard, that emitter and parser order `sign` and `||` differently on purpose, is already stated at `PRECEDENCE` and guarded by a test in `emit-precedence.spec.ts`.

**Validation**

- `packages/quereus`: eslint and the test type-check exit 0; 11644 tests passing, 23 pending.
- `yarn typecheck` ran over all packages with no error shown.
- `03-expressions.sqllogic` passes in store mode. The rest of `yarn test:store` was not run: the change is in the parser, above the storage layer.
- Tests of the other workspaces were not run again; the implement stage ran them, and this pass changed only docs.
