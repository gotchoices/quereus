---
description: A table has a check such as `check (a = b)`, and one of the columns may be NULL. The check accepts a row with NULL, but the planner took `a = b` as true for every row, so queries left such rows out or merged their groups. The planner now takes an equality from a check only when it can never be NULL.
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/analysis/check-extraction.ts   # `checkColumnInfo`, `equalityClaim`, `columnOperandClaim`, `neverNullType`, `columnsUnderGuard`
  - packages/quereus/src/planner/analysis/assertion-hoist-cache.ts   # passes `checkColumnInfo(table)`
  - packages/quereus/src/planner/analysis/sat-checker.ts   # `rejectsNull`, `excludesEveryValue`, `getNullRejecting`
  - packages/quereus/src/planner/analysis/partial-unique-extraction.ts   # `clauseForcesColumnNonNull` is now exported
  - packages/quereus/src/planner/analysis/null-rejection.ts   # comment only
  - packages/quereus/src/planner/nodes/plan-node.ts   # comment of `DomainConstraint`
  - packages/quereus/src/schema/derivation-stamp.ts   # history line of edition 2
  - packages/quereus/test/logic/40.2-check-extras.sqllogic   # last section
  - packages/quereus/test/logic/46-mutation-context.sqllogic   # FactFree, FactCase
  - packages/quereus/test/optimizer/check-derived-fds.spec.ts
  - packages/quereus/test/optimizer/predicate-contradiction.spec.ts
  - packages/quereus/test/optimizer/conditional-fds.spec.ts
  - docs/optimizer-fd.md
  - docs/optimizer-rule-families.md
difficulty: medium
---

# What was wrong

A check refuses a row only when it is false. With NULL in a column, `check (a = b)` is NULL and the row is stored. The planner read the check as true of every stored row and drew facts from it: `a` determines `b`, the two columns are equal, a column has a constant value. Both queries of the original report gave wrong rows before the change, and so did the variants with a guard, an assertion, a division by zero and a text column compared with a sum.

# What changed

**Equalities.** `handleEquality` and `recognizeGuardedBody` held two copies of the same shape analysis. Both now ask `equalityClaim`, which answers "same value", "pinned to a literal", "determined by another column", or nothing. The NULL rule lives there once:

- Each column must satisfy `columnNeverNullOnRead` (declared NOT NULL and verified). `checkColumnInfo(table)` supplies it as the required field `neverNull`, so a caller that passes raw table columns does not compile.
- In an implication such as `check (a is null or a = b)`, a guard clause that no NULL satisfies counts as "never NULL" for its column (`columnsUnderGuard`).
- The other side must be an expression `neverNullType` can read as never NULL, and the comparison must not convert either side. The second part covers `check (t = a + 1)` on a text `t`.

**Bounds.** Ranges, `between` and `in` lists stay on nullable columns. `DomainConstraint` now says that it bounds the values that are not NULL.

**Satisfiability.** `checkSatisfiability` reports a contradiction for a column only when a comparison with a literal, a literal binding, or a conjunct recognized by `null-rejection.ts` rejects NULL there. Otherwise the answer is `unknown` and the filter stays.

**Stored views.** The semantics edition was already raised from 1 to 2 since v6.4.0, so only the history line got this ticket's name.

# Where this differs from the ticket

- There is no `boundComparesNonNull`. `comparedLiteral`, from the earlier ticket about dates compared with text, already refuses a bound that is NULL, converts to NULL, or converts the column.
- `neverNullType` also reads `COLLATE`, and a `CASE` with an `ELSE` whose arms are all never NULL and of one type. The ticket allowed only literals and integer `+ - *`. Without `CASE`, the tests `case_fd` and `FactCase` could not reach the rule they were written for: their columns were already NOT NULL by default, so declaring them so changes nothing. Please check this extension with care.
- `FactFree` needed another expression to reach its rule, `b + case when who > 1 then 2 else 1 end` instead of `b + who`. Its rows and expected result are unchanged.
- The ticket names line 242 of `partial-unique-extraction.ts` as a caller that passes raw columns. No such call exists in the tree.

# Tests

| Test | What it verifies |
|---|---|
| `40.2-check-extras.sqllogic`, last section | the reported queries; a guard; an assertion; `10 / a` at 0; text compared with a sum, plain and guarded; limits that exclude each other with a NULL row stored; that `n is not null` still folds such a table to empty |
| same section, `eq_text` and `eq_literal` | `''` against a number, `between 1 and null`, `= null`. These passed before the change and are kept because the ticket lists them |
| `check-derived-fds.spec.ts`, "NULL gate" | 15 shapes that record nothing; `CASE` with `ELSE`; guards; bounds kept on nullable columns; verified against unverified NOT NULL |
| `predicate-contradiction.spec.ts`, one new case | domains that exclude each other prove nothing until a fact rejects NULL |

Changed existing cases: the column tables carry `neverNull: true`; `check (b = a + 1)` uses integer columns; `trim(…)` became `… collate binary` in the semantic-ordering cases, and the determinism case calls `f` inside a `CASE`, because a function call no longer yields a fact.

Four temporary mutations made the logic tests fail as intended: every column never NULL, NULL rejection ignored, `CASE` arms not walked, and the context-variable screen removed (for the last one `FactFree` and `FactCase` were also run on their own).

# Validation

All passing: the engine suite (467 spec files in four shards, then the bench and performance specs), every other workspace's tests, the test type-check, the build, the docs check and `bench:gate`. ESLint ran on `src/planner`, `derivation-stamp.ts` and `test/optimizer`, not on the whole package. In store mode only the logic files matching `15.1`, `40`, `46-`, `93.`, `95-`, `55.5` and `10.` were run. `test:fork-strict`, `test:context-strict`, `test:repr-strict` and `test:columns-strict` were not run.

# Known gaps

- Facts that are true but no longer recorded: `check (b = abs(a))` and any other function call, a minus sign before an operand (`b = -a`, `b = a + -5`; `b = a - 5` is still recorded), arithmetic on REAL, a text column compared with a number. Such a query can get a slower plan, not another result. How much a real schema loses was not measured.
- A NOT NULL column whose checks exclude every value no longer folds to empty without a conjunct on it. Such a table can hold no row, so nothing is lost but the fold.
- `docs/optimizer-fd.md` is at 11,999 of 12,000 words. Sentences in the row-invariant paragraph were shortened to make room; check that none lost its meaning.

# Filed

`backlog/bug-a-lens-mapping-that-loses-null-is-called-proven`: the lens prover ignores NULL when it tests a mapping against a column's `in` list. Verified by a run. It is a separate ticket because this one asked for that; `bug-a-mapping-that-reads-a-durations-spelling-is-called-lossless` touches the same functions and is linked.
