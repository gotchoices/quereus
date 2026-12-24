---
description: Looking up rows of a view by a column of the row a query is currently on used to read every row of the view's tables when the view joins two tables. The lookup now reads only the matching rows, as it already did for a fixed value.
architecture: docs/optimizer-rule-families.md#predicate-analysis-and-pushdown
files:
  - packages/quereus/src/planner/rules/predicate/rule-join-predicate-pushdown.ts
  - packages/quereus/src/planner/rules/cache/rule-nested-loop-right-cache.ts   # changed in review
  - packages/quereus/test/optimizer/rule-join-predicate-pushdown.spec.ts
  - packages/quereus/test/vtab/nested-loop-right-cache-scan-count.spec.ts   # one test added in review
  - docs/optimizer-rules.md
  - docs/optimizer-rule-families.md
  - docs/optimizer.md
  - docs/optimizer-joins.md
---

# What shipped

- `rule-join-predicate-pushdown` moves a `where` conjunct onto one side of a join even when it also reads a column of an enclosing query's row (`x.id = o.id`), so the table behind it can seek. An id the join itself creates (an `exists … as` flag) still keeps the conjunct above, and a conjunct containing a sub-query is treated as before.
- `rule-nested-loop-right-cache` now looks beneath correlated Filter, Project and Alias nodes at the top of a nested loop's right side and caches what lies there if it is uncorrelated. Added in review; see the first finding.

## Review findings

**Checked.** The implement diff, read before the handoff. Old and new pushdown rule compared in one process on 33 query shapes, for rows and plans, with rows read counted on the shapes where a branch might be re-read: right-branch equality, range and `or`; left, right and full joins; null-extended side; `in`, `exists` and `not exists`; lateral; nested correlation; three-way join; grouped derived table; CTE. The rules that ask whether a join branch is correlated (greedy commute, semi-join pushdown, nested-loop cache). Every doc naming either rule. Rows were identical on all 33 shapes.

**Found and fixed**

- *Regression: a correlated conjunct with no usable index made a nested loop re-read its right table once per left row.* `entry e join big b on b.w > e.amount where b.v < o.id` went from 2,244 rows read to 480,244. The pushed Filter made the right branch count as correlated, so the cache rule declined all of it. The handoff's statement that no shape reads materially more did not hold for this one. The cache now goes beneath the Filter, and the shape reads the same number of rows as before the ticket. Lateral joins filtering an unindexed column gain too: one went from 42,060 rows read to 760. One scan-count test added.
- *Docs.* `optimizer.md` and `optimizer-joins.md` described the cache rule as declining every correlated right side; both updated.

**Tripwire recorded**

- A correlated *range seek* on the right of a cross or theta join is re-run per left row, where one cached scan used to serve. In memory it was faster (117 ms against 359 ms) while reading more rows (5,224 against 944), so it matters only on a high-latency module. `NOTE:` at the correlation gate in `rule-nested-loop-right-cache.ts`.

**Handoff gaps**

- Right-branch, range and `or` conjuncts were run in the comparison above and return correct rows. Right-branch equality seeks. No permanent test was added for these beyond the scan-count test, which covers a right-branch range.
- SiteCAD's real `EffectiveParameter` view and Lamina were still not checked.

**No tickets filed.** The one major finding was fixed here, because the pushdown change caused it and the fix is contained in one rule.

**Tests reviewed.** The four implement-stage tests are kept: each pins a distinct join kind or the one new refusal.

**Validation**

- All `packages/quereus` specs pass: 11,460 passing, 23 pending, 0 failing. eslint and `tsc -p tsconfig.test.json --noEmit` are clean.
- One of the four test shards first stopped early with exit code 0 and no summary. It passed in full on three later runs. It stopped near the transaction-overlap tests, which this change does not touch, and is reported in `tickets/.pre-existing-error.md`.
- Not run: `yarn test:store` and the other packages' suites.
