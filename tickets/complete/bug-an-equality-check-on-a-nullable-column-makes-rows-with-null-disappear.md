---
description: A table has a check such as `check (a = b)`, and one of the columns may be NULL. The check accepts a row with NULL, but the planner took `a = b` as true for every row, so queries left such rows out or merged their groups. The planner now takes an equality from a check only when it can never be NULL.
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/analysis/check-extraction.ts
  - packages/quereus/src/planner/analysis/assertion-hoist-cache.ts
  - packages/quereus/src/planner/analysis/sat-checker.ts
  - packages/quereus/src/planner/analysis/partial-unique-extraction.ts
  - packages/quereus/src/planner/analysis/null-rejection.ts
  - packages/quereus/src/planner/nodes/plan-node.ts
  - packages/quereus/src/schema/derivation-stamp.ts
  - packages/quereus/test/logic/40.2-check-extras.sqllogic
  - packages/quereus/test/logic/46-mutation-context.sqllogic
  - packages/quereus/test/optimizer/check-derived-fds.spec.ts
  - packages/quereus/test/optimizer/predicate-contradiction.spec.ts
  - packages/quereus/test/optimizer/conditional-fds.spec.ts
  - docs/optimizer-fd.md
  - docs/optimizer-rule-families.md
---

# What was done

A check refuses a row only when it is false, so a row for which `check (a = b)` is NULL is stored. The planner read the check as true of every row.

- **Equalities.** `equalityClaim` in `check-extraction.ts` is now the one place that decides what an equality in a check or an assertion says, with or without a guard. It claims something only when no stored row can make the comparison NULL: each column is NOT NULL and verified, or a guard clause rules NULL out for it, and any other operand is a shape `neverNullType` reads as never NULL.
- **Bounds.** Ranges and `in` lists are still recorded for nullable columns. A `DomainConstraint` is now defined as a bound on the values that are not NULL.
- **Contradictions.** `checkSatisfiability` reports a contradiction for a column only when something also rejects NULL there.

# Known gaps

- Some true facts are no longer recorded: `check (b = abs(a))` and other function calls, a minus sign before an operand, arithmetic on REAL, a text column compared with a number. Such a query can get a slower plan, not another result. The effect on a real schema was not measured.
- A NOT NULL column whose checks exclude every value no longer folds its table to empty without a condition on that column. Such a table can hold no row.

# Review findings

**Checked by reading.** The implement diff; every consumer of the extracted facts and of `checkSatisfiability` (table reference, assertion hoist, contradiction rule, set-operation write routing, lens prover); the rule for guard clauses that rule NULL out; the integer `+ - *` rule against `BinaryOpNode`'s own; the shortened row-invariant paragraph in `docs/optimizer-fd.md`, which lost no rule.

**Checked by running queries** (scripts not kept, no wrong row found):

- The `CASE` and `COLLATE` extension of `neverNullType`, which the handoff asked to have examined: a NOCASE column that decides a `CASE` or is compared with `collate binary`, a condition that is NULL, BOOLEAN, ANY, DATE and REAL columns, integers beyond 2^53. A NOCASE column yields no fact, because the collation gate already refuses any operand that contains one.
- Dropping NOT NULL from a column after its check or assertion had given facts: the next query sees the new state.
- Guards: a column ruled non-NULL by its guard, beside another that is not.
- Outer joins that add NULL to columns with facts, and a table whose bounds exclude each other, read alone and through inner and left joins.

**Fixed here (minor).** Two comments, in `plan-node.ts` and `null-rejection.ts`, had new text run into the old paragraph on one long line; they are now separate paragraphs.

**Major findings.** None, so no ticket was filed. The lens prover's own NULL defect was filed by the implement pass as `bug-a-lens-mapping-that-loses-null-is-called-proven`; its site and reproduction were read and stand as written.

**Tripwires.** None recorded: the remaining gaps only lose a possible optimization, and they are listed above.

**Tests.** None added or cut. The probes above found no defect and the NULL rule is covered at both layers. The `eq_text` and `eq_literal` cases passed before the change; they stay because the original ticket asked for them.

**Documentation.** `optimizer-fd.md`, `optimizer-rule-families.md`, `types-inference.md` and `module-capabilities.md` match the code. `optimizer-fd.md` is one word under its 12,000-word limit, which `yarn docs:check` already reports.

# Validation

All passing: lint and the test type-check of the engine package; the engine suite (11,691); the same suite in the four strict modes the implement pass had not run (fork, context, representation, columns); all SQL logic files in store mode; every other workspace's tests; the script tests; the library build; the docs check. `bench:gate` was not repeated, since this pass changed only comments.
