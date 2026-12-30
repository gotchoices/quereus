---
description: A query with a window function ignored its final `order by` when the sort column was not written out in the select list, so rows came back in the wrong order and `limit` kept the wrong ones. The final sort now always runs on the finished rows.
architecture: docs/window-functions.md
files:
  - packages/quereus/src/planner/building/select.ts
  - packages/quereus/src/planner/building/select-modifiers.ts   # `applyOrderBy`, unchanged, now the only placement for a window query's sort
  - packages/quereus/src/schema/derivation-stamp.ts   # history line of edition 2
  - packages/quereus/test/logic/07.5-window.sqllogic   # lines ~1631-1660 and the last section
  - packages/quereus/test/plan/window-one-sided-frames.spec.ts
  - docs/sql-select.md   # § 3.5
  - docs/window-functions.md   # § The query's final ORDER BY
  - docs/runtime.md   # § Corollary: a published source row reaches only the adjacent consumer
severity: wrong-result
difficulty: easy
---

# What changed

`buildSelectStmt` no longer looks for sort columns missing from the select list, builds no `SortNode` below the `WindowNode`, and no longer switches off the sort above. `applyOrderBy` always sorts above the window's projection. A key on an unselected column reads it from the projection's live source row, because the window passes its input columns through.

`BUILTIN_SEMANTICS_EDITION` stays 2: v6.4.0 had 1, so the raise for the next release is already made. This ticket's name is added to that history line.

# Tests

| Test | Verifies |
|---|---|
| `07.5-window.sqllogic`, last section (new) | the ticket's four queries; qualified name with `desc`; two windows, one partitioned; `distinct`; `limit` in a subquery; `lead` (key comes from the emitted row); an alias that hides a source column; an aggregate query without `group by` sorting its input |
| the two `wg.b` queries there (changed) | expected the wrong order before; their windows now sort by `a, b`, so the numbers are defined |
| `window-one-sided-frames.spec.ts` (changed) | the `range` cases on `r`, `rnull` and `rtext`, including the two that must stay buffered, read `from (select * from … order by k, id) q`. Without the lower sort nothing else gives the window an ordered source |

The line number `07.5-window.sqllogic:1959` in `docs/runtime.md` and `merge-join.ts` is still right: edits above it kept the line count.

# Checked by hand

- **Upgrade over a real LevelDB store.** Two materialized views of this shape with `limit 2` were created with the old `dist` and opened with the new one. With the stale-view entries rewritten to the format v6.4.0 leaves (`[]`), both views were computed again (ids 2, 4 became 3, 4), with one warning. No permanent test was added: `mv-rehydrate-adopt.spec.ts` already covers the edition mechanism.
- **Same edition.** With the entries left at edition 2, a view whose key changed is filled again, but one whose key did not keeps the old rows. That affects only stores written by unreleased builds from this cycle; it follows from the rule of one step per release.
- **Optimizer rules that could remove the key's column.** Queries over a view with computed columns, a CTE, a union, an inner join and a left join all sorted correctly. Projection pruning and join elimination do not look through a `WindowNode`, and required-column narrowing reads a window's input whole.

# Points for the reviewer

- `bug-the-key-value-store-keeps-view-rows-an-older-engine-computed` has landed, so the source ticket's advice to run `refresh materialized view` by hand no longer applies. The release note does not carry it.
- The source ticket names `row_number() over ()` as a case that changes. This engine refuses that query ("requires ORDER BY clause"), so the docs speak of ties and of windows without an order instead.
- `select id from v order by lower(c)`, without a window and with `c` computed by the view, fails with "No row context found". It is already described in `bug-sorting-by-an-alias-and-an-unselected-column-fails-or-sorts-wrongly`, which asked for confirmation: it is confirmed by a run.
- Known cost, documented in the release note: when the window's order and the final order agree, such a query with `limit` now reads and sorts every row. Dropping a sort over input already in that order is separate work; no ticket was filed for it.
- `.release-notes.pending.md` (untracked by design) has an entry.

# Validation

All pass: `yarn build`, `yarn typecheck`, lint of `@quereus/quereus`, and the tests of every workspace. For `@quereus/quereus`: memory 11,655, `test:store` 11,648, `test:context-strict` 11,658.
