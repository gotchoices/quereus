---
description: A query that looks up the latest price or reading at or before a given time can return a wrong one, or none where there is one. It happens when the looked-up table is not keyed by time, and when the list on the left runs newest first.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/optimizer-streaming.md
files:
  - packages/quereus/src/planner/rules/join/rule-lateral-top1-asof.ts   # `tableAdvertisesAsof` (241), the checks (343-398), the new node (410)
  - packages/quereus/src/planner/nodes/asof-scan-node.ts   # comments on what the inputs must provide
  - packages/quereus/src/runtime/emit/asof-scan.ts   # both emitters walk forward only (167, 319); comment only
  - packages/quereus/src/planner/rules/retrieve/rule-grow-retrieve.ts   # `trySortAbsorbViaIndexOrdering` (836); no change
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (32)
  - packages/quereus/test/logic/84-asof-scan.sqllogic
  - packages/quereus/test/logic/84.1-asof-scan-indexed.sqllogic   # new, needs `create index`
  - packages/quereus/test/optimizer/asof-scan.spec.ts
  - docs/optimizer-streaming.md   # § Streaming asof scan (11-133)
repro: read in the source at v6.4.0. Nothing was run.
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table trades (id integer primary key, ts integer);
insert into trades values (1, 40), (2, 75), (3, 200);
create table quotes (id integer primary key, ts integer, bid real);
create index quotes_ts on quotes (ts);
insert into quotes values (1, 150, 1.5), (2, 50, 1.0);

select t.id, q.bid
from (select id, ts from trades order by ts) t
left join lateral (
  select bid from quotes q where q.ts <= t.ts order by q.ts desc limit 1
) q on true;
```

| `t.id` | `t.ts` | Expected | Today |
|---|---|---|---|
| 1 | 40 | null | null |
| 2 | 75 | 1.0 | null |
| 3 | 200 | 1.5 | 1.0 |

The same happens without the index when the key of `quotes` is `ts desc`.

The second case needs no special table. With `quotes (ts integer primary key, bid real)` and `order by ts desc` on the left, the trades arrive as 200, 75, 40 and all three get 1.5.

"Earliest at or after" (`q.ts >= t.ts order by q.ts limit 1`) fails in the same ways. The answer is right whenever both sides happen to be in time order.

# Why

`ruleLateralTop1Asof` turns this join into one pass over both inputs. The pass goes forward only, so both inputs have to arrive ascending by the compared column. The rule ensures neither.

- **Right side.** It asks the module whether it *could* deliver that order, throws the plan away, and uses the bare table. That table is planned later without an order, so it is read in key order.
- **Left side.** It looks for an entry in `monotonicOn` for the column and does not look at the direction.

# Expected

The same rows as the plain lateral join, which runs the inner query for every left row.

# Direction

All in `rule-lateral-top1-asof.ts`:

1. **Right: require the order.** Put an ascending `SortNode` on the compared column over the right input. `ruleGrowRetrieve` visits it next and normally replaces it with the ordered index walk, so the usual plan has no sort. Where that is impossible, for instance over a subquery with its own `limit`, the sort stays and runs.
2. **Left: check the direction.** Fire only when the entry says `asc`. Otherwise the plain lateral join runs, as it does for an unsorted left side.
3. **Decline when the right input itself reads the left row.** In `(select ts, bid from quotes where symbol = t.symbol) q` the condition sits inside the subquery, below the filter that the rule examines. The rule fires, the right side is read before there is a left row, and the query fails with "No row context found". `isCorrelatedSubquery(peeled.filter.source)` answers this. The function is already imported.

Why the left needs a check and no sort: `monotonicOn` on the left comes from a `SortNode` or from a function such as `generate_series`, and both keep their order. A plain table makes no such claim at this point.

Considered: sorting inside the emitter. The planner would then not choose the ordered index, and rows that arrive in order would be sorted again.

# Edge cases

- A right table whose ascending key is the compared column: same rows, no sort.
- Null in the compared column: sorted first and skipped, as today.
- With further equalities (`q.symbol = t.symbol`), an order over the whole input is also an order within each symbol.
- Several right rows with the same time: SQL leaves the choice open, and it can differ from today.
- A left side that runs newest first is slower than today, because it runs the inner query per row. The document gets the advice to sort the left side ascending and to put `desc` on the outer query.
- An `order by … nulls last` on the left makes no `monotonicOn` claim, so the rule does not fire, as today.

# What changes for existing data

No stored format changes. The result of a query does, and a materialized view over such a join can have stored wrong rows. Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line.

# Related

- `feat-store-secondary-index-monotonic-advertisement` (backlog) would let this rule fire over secondary indexes of the key-value store. It must not land before this ticket.
- `bug-asof-match-column-ignores-semantic-ordering` (backlog) stays open: the emitters compare durations and JSON as text. With this change the right side is sorted by the type's own order, so for those types the two disagree in one more place. Nothing gets worse for dates and numbers.

# Tests

- `84.1-asof-scan-indexed.sqllogic` (new): the example above, "earliest at or after", and a lookup per symbol. All fail today.
- `84-asof-scan.sqllogic`: a right table with `ts integer primary key desc`; a left side `order by ts desc`, with and without `limit 2`; both forms; the query from point 3 with a row for each symbol.
- `asof-scan.spec.ts`: the plan reads `quotes_ts` and has no sort on the right; the sort stays over a subquery with its own `order by … limit`; the hash and the merge strategy give the same rows; no asof scan for a descending left side.
- Compare each query with the same query and the rule switched off (`tuning.disabledRules: ['lateral-top1-asof']`). That finds the next fault of this kind.
- `51-materialized-views.sqllogic`: a materialized view over the example holds the rows of the plain select.
