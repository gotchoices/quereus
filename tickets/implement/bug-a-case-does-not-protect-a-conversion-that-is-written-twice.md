---
description: A `case` or an earlier `where` condition no longer protects a conversion when the same conversion is written twice in the query. The query fails on a row that the condition was written to keep away from it.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/planner/rules/cache/rule-scalar-cse.ts   # 84-120 and 163-178: collects from every branch; 294-302 and 345-361: puts the shared column below the filter and the sort
  - packages/quereus/src/runtime/emit/case.ts   # 74-92: evaluates only the branch that is taken
  - packages/quereus/src/runtime/emit/filter.ts   # 31-47: runs the conditions in order and stops at the first that rejects
  - packages/quereus/src/planner/rules/predicate/rule-predicate-pushdown.ts   # 154-189: can move a condition below the shared column
  - packages/quereus/src/planner/rules/predicate/rule-filter-conjunct-ordering.ts   # the NOTE, 26-38
  - docs/optimizer-costing.md   # 60-75
  - packages/quereus/test/logic/86-scalar-cse.sqllogic
  - packages/quereus/test/optimizer/scalar-cse.spec.ts
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result (a correct query fails)
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table items (id integer primary key, kind text, v text);
insert into items values (1, 'n', '12'), (2, 't', 'abc');

select case when kind = 'n' then integer(v) else 0 end as a,
       case when kind = 'n' then integer(v) * 2 end as b
from items order by id;
```

Expected: `12, 24` and `0, null`. Today: `Cannot convert to INTEGER: Cannot convert 'abc' to INTEGER`. With only one of the two columns the query works.

The same with a condition:

```sql
select integer(v) as x, integer(v) * 2 as y, length(v) as l from items where length(v) = 2;
```

Row 2 has a length of 3 and is not wanted, and the query fails on it.

# Why

`rule-scalar-cse` finds an expression that occurs more than once in a chain of project, sort and filter, computes it in one place and reads the result everywhere else. Two things go wrong:

- It collects from inside every branch of a `case`, as if each branch ran for each row.
- It puts the shared column at the bottom of the chain, below the filter and the sort, so it is computed for rows that the filter rejects.

`case` evaluates only the branch it takes, and a filter stops at the first condition that rejects. The rule breaks both. For an expression that cannot fail this costs time only. Conversions such as `integer()` and functions registered by an application can fail.

# Expected

Sharing an expression never evaluates it for a row for which the query as written would not.

# Direction

Walk the chain from the bottom up and decide for each level. An expression may be shared below an operator only if that operator evaluates it for **every** row it reads, and it occurs at least twice at that level and above.

- **Always evaluated in a `case`:** the base expression and the first `when`. Not the later ones, no `then`, no `else`.
- **`and` / `or`:** the left operand.
- **A filter:** its first condition. The whole `and` is never a candidate.
- **A project or a sort:** every expression, with the two rules above inside each.

An expression that is not always evaluated at one level can still be shared at a higher one: above the filter, where the rejected rows are gone. Put the shared column there, keep the order of the operators as it was, and rebuild each with its own `withChildren`.

One more case has to be refused. When a condition reads a shared column and a later condition does not, `rule-predicate-pushdown` moves the later one below the shared column, ahead of the condition that guards it. Do not share there, except when the later condition compares a column with a constant, which cannot fail.

`and`, `or` (with a subquery) and `case` are the only scalar emitters that skip an operand; the others evaluate all of theirs, `coalesce` and `iif` included.

# Two statements in the source to correct

`docs/optimizer-costing.md` (60-75) and the NOTE in `rule-filter-conjunct-ordering.ts` (26-38) say that no scalar expression raises an error, so the order of conditions in a `where` does not matter. `integer('abc')` raises one. Both should say so, and say that `case` is the way to guard a conversion. This ticket makes that true.

# What else changes

- Some expressions that were shared are computed twice again: those in two different branches, and those that only a later condition reads. The row that would have failed is the reason.
- No storage or message format changes. `BUILTIN_SEMANTICS_EDITION` does not rise: a query that returned rows returns the same rows, and one that failed stored nothing.

# Not covered

- `rule-filter-conjunct-ordering` can still move a later condition of a `where` ahead of the one that guards it, by cost or by statistics. That is the documented behaviour, once the documents are corrected.
- A filter over a derived table (`from (select … ) q where …`) can also be pushed ahead of a condition inside it.
- A subquery inside a `case` branch that `rule-scalar-agg-decorrelation` turns into a join. This was not traced.

# Tests

- `86-scalar-cse.sqllogic`: both queries above (they fail today); the conversion in the first `when`; in a later `when`; in `else`; on the right of `and` and `or`; in a sort key above a filter; in the second condition of a `where` and in the select list.
- `scalar-cse.spec.ts`, with a function that records its arguments: it is not called for a row the filter rejects, nor for a row whose `case` takes another branch. It is called once for each row where the expression is always evaluated, so the sharing itself still works.
- `scalar-cse.spec.ts`: a guard on a shared column followed by a condition that can fail; and one followed by `x = 5`, which still shares.
- The existing plan tests there that expect the shared project at the bottom of project, sort, filter.

# Not verified

- How many of the plans in the test suite lose a shared column.
