---
description: The optimizer may answer a query from a materialized view when the view holds every row the query asks for. It decides that by comparing the two filters letter for letter, so for quoted numbers, durations and columns that ignore case it can pick a view that lacks some of the rows, and they are missing from the result.
architecture: docs/mv-query-rewrite.md
files:
  - packages/quereus/src/planner/analysis/query-rewrite-matcher.ts   # 415-433 and 726-742: both filters go through `recognizeConjunctiveClauses` / `guardClausesEntail`
  - packages/quereus/src/planner/analysis/partial-unique-extraction.ts   # `recognizeConjunctiveClauses` (196), `guardClausesEntail` (221), `clausesEqual`, `rangeSubset`, and the `literalValue` calls from 381
  - packages/quereus/src/planner/analysis/coverage-prover.ts   # 571-607: the other user of the two functions
  - packages/quereus/src/planner/analysis/check-extraction.ts   # `comparedValue`: the conversion a comparison applies to a literal
  - packages/quereus/test/query-rewrite.spec.ts
repro: verified
severity: wrong-result
likelihood: unusual
difficulty: medium
tradeoffs: It needs a filtered materialized view and a query on the same table with a wider filter, spelled so that text order and the column's own order disagree; declining the view for such columns is cheap but gives up some fast plans.
---

Found while working `bug-a-check-that-compares-a-date-with-text-makes-queries-lose-rows`, whose text named the first case below as a suspicion.

# Reproduction

Each case was run on the tree of 2026-12-29. The table has 500 rows, so that reading the view is cheaper than reading the table.

```sql
create table s (id integer primary key, qty integer, a integer, b integer);
with recursive n(i) as (select 1 union all select i + 1 from n where i < 500)
	insert into s select i, case when i <= 3 then 8 + i else 0 end, i, i from n;
create materialized view mv as select id, qty from s where qty >= '10';
analyze;
select id, qty from s where qty >= '9';
-- expected the rows with 9, 10 and 11; the row with 9 is missing
select id, qty from s where qty >= 9;
-- all three
```

The same with other columns in place of `qty integer`:

| Column | Filter of the view | Filter of the query | Missing row |
|---|---|---|---|
| `d timespan` | `d >= 'PT100M'` | `d >= 'PT30M'` | `'PT45M'` |
| `k text collate nocase` | `k >= 'N'` | `k >= 'l'` | `'m'` |

# Why

The rewrite uses a view when the query's filter implies the view's filter. Both filters are read from the syntax tree into limits, values and equalities (`recognizeConjunctiveClauses`), and `guardClausesEntail` compares those. Two things differ from what the query itself compares:

- The literal is kept as written. The engine first converts it to the column's type, so `'9'` and `'10'` compare as numbers, but the rewrite compares them as text.
- The values are compared by storage class and plain text order. The column's collation and the order of a duration or JSON type are ignored.

# Expected

The rewrite compares two filters as the engine compares them for that column. Where it cannot, it does not use the view. A view is never used for a query that asks for a row the view does not hold.

# Constraint

`recognizeConjunctiveClauses` also reads the filter of a partial unique index, for the coverage prover and for facts about uniqueness. Such a filter is evaluated by `compilePredicate` (`vtab/memory/utils/predicate.ts`), which does not convert literals and ignores the collation. The recorded clause has to match that, so converting inside the shared function is right for an index only together with `bug-a-partial-unique-index-accepts-duplicates-or-refuses-a-column-change`. The coverage prover compares a view's filter with an index's filter and so reads both kinds.

A `select distinct` can now be answered from a grouped view (`distinct-reaches-materialized-view-substitution`). It goes through the same comparison of filters as a `group by`, so it reaches this fault too when the grouped view has a filter.

`debt-mv-join-rewrite-ignores-body-where` asks the join half of the same file to compare the view's filter. It proposes these two functions for that and would take over this fault.
