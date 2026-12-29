---
description: A table has a check such as `check (a = b)`, and one of the columns may be NULL. The check accepts a row with NULL, but the planner takes `a = b` as true for every row. A filter above a join then leaves such rows out, and `group by b, a` puts different groups into one.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/analysis/check-extraction.ts   # `getTrustedCheckExtraction` (96), `handleEquality` (405), `handleInequality` (471), `recognizeGuardedBody` (653), the `between` and `in` arms (341, 362)
  - packages/quereus/src/planner/analysis/assertion-hoist-cache.ts   # 166-171: the same extraction for `create assertion`
  - packages/quereus/src/planner/analysis/sat-checker.ts
  - packages/quereus/src/planner/analysis/partial-unique-extraction.ts   # 242: a caller that passes raw columns
  - packages/quereus/src/planner/nodes/plan-node.ts   # the comment of `DomainConstraint` (~244)
  - packages/quereus/src/vtab/capabilities.ts   # `columnNeverNullOnRead` (178)
  - docs/optimizer-fd.md
repro: read in the source at v6.4.0. Nothing was run.
severity: wrong-result
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table tasks (id integer primary key, a integer null, b integer null, kind text null,
	check (a = b), check (kind = 'x'));
create table marks (task integer primary key);
insert into tasks values (1, 1, 1, 'x'), (2, 1, null, null);
insert into marks values (1), (2);

select t.id from tasks t join marks m on m.task = t.id where t.a = 1;
-- expected 1 and 2; 2 is missing
select b, a, count(*) from tasks group by b, a;
-- expected two groups of 1; one group of 2 comes back
```

Row 2 is allowed. A check refuses a row only when it is false, and here both are NULL.

# Why

`check-extraction.ts` takes `a = b` and `kind = 'x'` as facts about every stored row: functional dependencies, an equivalence class, a constant binding. They are false for row 2. The planner then adds `b = 1` to the filter, and `group by` drops a column it believes to be determined by another.

`select id from tasks where a = 1` is right today, because the filter moves into the scan before anything is inferred. A test needs a filter above a join, or a `group by`.

# Expected

The planner takes an equality from a check only when it can never be NULL for a stored row.

# Direction

- `checkColumnInfo(table)` builds collation, type and `neverNull` of each column, the last from `columnNeverNullOnRead` (declared NOT NULL, and verified). `neverNull` is a required field, so a caller that passes raw table columns does not compile.
- `equalityNeverNull` decides in `handleEquality` and `recognizeGuardedBody`. Each column is never NULL, or the guard rules NULL out, as in `check (a is null or a = b)`. Other operands are literals or integer `+`, `-`, `*`. The comparison must not turn a value into NULL.
- `boundComparesNonNull` decides for ranges, `between` and `in`. These may stay on nullable columns, because `DomainConstraint` now says that it bounds the values that are not NULL.
- `sat-checker.ts` follows that rule. It records for each column whether a conjunct or a literal binding rejects NULL. Without one, the column's domains do not prove that a filter keeps no row. `planner/analysis/null-rejection.ts` stays the place that says which predicates reject NULL; the comment there names this use.
- `assertion-hoist-cache.ts` passes the same information. An assertion admits a NULL in the same way.

Rejected: attach `is not null` as a condition to each fact. Equivalence classes and bindings cannot carry a condition, so it would need two mechanisms.

# Edge cases

- `check (b = 10 / a)` on NOT NULL columns is NULL at `a = 0`, so any `b` is stored.
- `check (t = 5)` on a text column: `''` converts to NULL.
- `check (t = a + 1)` on a text column `t`, with both columns NOT NULL: `'6'` and `'6.0'` both pass for `a = 5`, so `a` does not determine `t`. Run on the tree of 2026-12-29: with those two rows, `select a, t, count(*) from c group by a, t` returns one group of 2 instead of two groups of 1. The rule above already covers it if "must not turn a value into NULL" is read as "must not convert the column". The one-way arms of `handleEquality` and `recognizeGuardedBody` need that test for `col = <expression>`; `columnPairConverts` in the same file is the test for two columns.
- `check (n in (1, null))`, `check (m between 1 and null)`, `check (a = null)` are never false, so they prove nothing.
- `check (n > 5), check (n < 3)` on a nullable column: a row with NULL is stored, so the table is not empty. Run on the tree of 2026-12-29 in this form: with `check (a between 5 and 1)` on a nullable `a`, any filter the scan does not take, such as `where id + 0 > 0`, returns nothing although rows with NULL are stored.
- A NOT NULL column that its module reports as unverified counts as nullable.
- Columns are NOT NULL unless declared otherwise, so most tables keep their facts.

**Cost.** Some true facts are no longer recorded: `check (b = abs(a))`, arithmetic on REAL, an equality between text and a number. Such a query can get a slower plan, not another result.

# Formats

Nothing in the stored layout changes. The result of some queries does, and a materialized view that filters above a join or groups by such columns has stored the wrong rows. Its derived key can change as well. Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line.

# Tests

- `test/logic/40.2-check-extras.sqllogic`: the three queries above, a check with a condition, an assertion, and each edge case with a stored row. The first ones fail today.
- `test/optimizer/check-derived-fds.spec.ts`: verified, nullable and unverified columns. Existing cases declare their columns NOT NULL.
- `test/optimizer/predicate-contradiction.spec.ts`: domains that exclude each other prove nothing until a conjunct rejects NULL.
- `test/optimizer/conditional-fds.spec.ts`: the new column information.

`case_fd` in `40.2-check-extras.sqllogic` and `FactFree` and `FactCase` in `46-mutation-context.sqllogic` keep a right result but no longer reach the rule they were written for. Declare their columns NOT NULL, so that they do.

`docs/optimizer-fd.md` is 3 words below its limit of 12,000. Shorten a sentence near the check section for each one added.

# Related

- `bug-function-reregistration-leaves-stale-optimizer-facts` and `feat-filter-narrows-on-null-rejecting-comparisons` (both backlog) touch the same files. No order is needed.
- `bug-a-check-that-compares-a-date-with-text-makes-queries-lose-rows` and `bug-a-filter-on-a-column-computed-from-another-loses-rows` are about other facts from the same place.
- `enumerableDomain` (`schema/lens-prover.ts` 1465) reads a check `in (…)` and ignores NULL. It can call a written inverse proven although NULL does not come back. That needs its own ticket.

# Not verified

- How much slower a real schema gets by the facts that are given up.
