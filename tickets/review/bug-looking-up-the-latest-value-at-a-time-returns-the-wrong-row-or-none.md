---
description: A query that looks up the latest price or reading at or before a given time could return a wrong one, or none where there is one. It now gives the same rows as the plain, slower way of running it.
architecture: docs/optimizer-streaming.md
files:
  - packages/quereus/src/planner/rules/join/rule-lateral-top1-asof.ts   # the whole behaviour change
  - packages/quereus/src/planner/nodes/asof-scan-node.ts   # comments only
  - packages/quereus/src/runtime/emit/asof-scan.ts   # comment only
  - packages/quereus/src/schema/derivation-stamp.ts   # ticket added to the history line of edition 2
  - packages/quereus/test/logic/84-asof-scan.sqllogic
  - packages/quereus/test/logic/84.1-asof-scan-indexed.sqllogic
  - packages/quereus/test/logic/51-materialized-views.sqllogic
  - packages/quereus/test/optimizer/asof-scan.spec.ts
  - docs/optimizer-streaming.md   # § Streaming asof scan
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

# What was wrong

`ruleLateralTop1Asof` turns "latest row at or before" (and "earliest at or after") into an `AsofScanNode`, one forward pass over both inputs. Both inputs must arrive ascending by the compared column, and the rule made sure of neither. All reported cases were reproduced before the change.

# What changed

All in `rule-lateral-top1-asof.ts`:

1. **Right side is ordered.** An ascending `SortNode` on the compared column goes over the right input. `grow-retrieve` normally turns it into the ordered index walk; otherwise the sort runs.
2. **Left side must be ascending.** A descending left side now runs as the plain lateral join.
3. **Declines when the right input reads the left row below the filter.** This uses `readsColumnsOf(source, node.left)` and not `isCorrelatedSubquery`, which the ticket named: a right side that reads a row from *outside* the join is no problem, and the rule still fires there.
4. **Not in the ticket: declines when the two compared columns have different collations.** Each side is sorted under its own collation but compared under the pair's. With a `nocase` left column and a plain right column the rows differed from the plain join, before this change and with points 1–3 alone.

`BUILTIN_SEMANTICS_EDITION` had already gone from 1 to 2 since v6.4.0, so only the name was added.

# Tests

- `84.1-asof-scan-indexed.sqllogic` (new): right table keyed by id with an index on time; latest, earliest, per symbol, and a null time.
- `84-asof-scan.sqllogic`: left side newest first, with and without `limit 2`; right table keyed `ts desc`, both forms; the condition inside the subquery (used to fail with "No row context found").
- `51-materialized-views.sqllogic`: a stored view over such a join holds the right rows.
- `asof-scan.spec.ts`, block "input order": the plan reads the index with no sort on the right; the sort stays over a subquery with its own `order by … limit`; no asof scan for a descending left side or for different collations; still an asof scan when the right side reads a row from outside the join; four queries compared with the rule switched off, under hash and, except per symbol, merge.

The three `.sqllogic` files fail with the old rule.

# Validation

`@quereus/quereus`: full `test` passes (11756), and lint passes. The full run came before the collation case moved from `84` to the spec; the `84*`, `51` and asof tests were run again after that. In store mode only `84*` and `51` were run, also before that move, and they pass. The tests of the other packages were not run.

# Known gaps

- The per-symbol lookup never uses the merge strategy, because the left side has no symbol prefix in its order. So the merge strategy with a symbol is untested here, as before.
- Durations and JSON as the compared column are still compared as text: `bug-asof-match-column-ignores-semantic-ordering` (backlog).
- Filed: `bug-stored-view-over-a-latest-value-lookup-is-refused` (backlog). A stored view over the plain form of this join is refused, because `AsofScanNode` drops the left side's key. That is why the test in `51` uses `group by t.id`.
