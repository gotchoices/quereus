---
description: A query that looks up the latest price or reading at or before a given time could return a wrong one, or none where there is one. It now gives the same rows as the plain, slower way of running it.
architecture: docs/optimizer-streaming.md
files:
  - packages/quereus/src/planner/rules/join/rule-lateral-top1-asof.ts
  - packages/quereus/src/planner/rules/access/rule-asof-strategy-select.ts   # comment only
  - packages/quereus/src/planner/nodes/asof-scan-node.ts   # comments only
  - packages/quereus/src/runtime/emit/asof-scan.ts
  - packages/quereus/test/logic/84-asof-scan.sqllogic
  - packages/quereus/test/logic/84.1-asof-scan-indexed.sqllogic
  - packages/quereus/test/logic/51-materialized-views.sqllogic
  - packages/quereus/test/optimizer/asof-scan.spec.ts
  - docs/optimizer-streaming.md   # § Streaming asof scan
---
# Latest-value lookups return the right row

`ruleLateralTop1Asof` turns "latest row at or before" and "earliest at or after" into an `AsofScanNode`, one forward pass over both inputs. Both must arrive ascending by the compared column. The rule now sorts the right input on it (normally absorbed into an ordered index walk) and requires an ascending left input. It leaves the plain lateral join in place when:

- the two compared columns have different collations,
- the right input reads the left row below the filter,
- an equality compares with a column from outside the join.

An unmatched left row now shows null to every expression above the scan, under both strategies.

## Review findings

**Checked.** The diff of `ticket(implement): bug-looking-up-the-latest-value-at-a-time-returns-the-wrong-row-or-none`, the rule, the strategy rule, both emitters and the docs that mention the asof scan. A scratch spec, since deleted, compared about 35 queries with the rule on and off, with the merge threshold at zero and out of reach. It covered left sides that are filtered, joined, grouped, distinct, unioned or limited; right sides that are filtered or of another numeric type; chained lookups; and lookups inside a correlated subquery.

**Fixed here**

- **Merge strategy: an unmatched row showed a value instead of null.** With `select t.ts, coalesce(q.bid, -1) …`, `where q.bid is null` or an outer sort, left rows before the first right row got that first row's value. The null padding was as wide as the projected columns, while the lookup by column uses positions in the whole right row, so the read fell through to the right scan's cursor. By default this needs a right table estimated at 10000 rows or more. It is older than this ticket. The padding now has the full width. The hash, nested-loop and merge joins already pad to the full right width.
- **`where q.symbol = o.symbol`, with `o` outside the join, failed** with "could not resolve partition-attr ids". Also older. The rule now declines.
- `docs/optimizer-streaming.md` said the memory module offers the needed order only for the primary key; it does so for indexes too. A comment in `rule-asof-strategy-select.ts` said an advertised order is always ascending, which was the wrong assumption behind this bug.

Both defects have a test in `asof-scan.spec.ts`, block "input order".

**Tests of the implement stage.** Kept as they are: each pins a reported case or a condition of the rule.

**Filed.** Nothing new. `bug-asof-match-column-ignores-semantic-ordering` and `bug-stored-view-over-a-latest-value-lookup-is-refused` (both backlog) still stand.

**Tripwires.** None added. The merge strategy with a per-symbol lookup is still untested, because no plan was found that reaches it; the doc says so under "Strategy selection".

**Validation.** `@quereus/quereus`: full `test` (11759 passing) and lint pass. In store mode only the `51-*` and `84*` logic files were run, and they pass. The asof tests also pass with the strict row-context check on. The tests of the other packages were not run.
