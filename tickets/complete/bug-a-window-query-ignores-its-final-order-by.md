---
description: A query with a window function ignored its final `order by` when the sort column was not written out in the select list, so rows came back in the wrong order and `limit` kept the wrong ones. The final sort now always runs on the finished rows.
architecture: docs/window-functions.md
files:
  - packages/quereus/src/planner/building/select.ts
  - packages/quereus/src/planner/building/select-modifiers.ts   # `applyOrderBy`, unchanged, the only placement for a window query's sort
  - packages/quereus/src/schema/derivation-stamp.ts   # history line of edition 2
  - packages/quereus/test/logic/07.5-window.sqllogic   # lines ~1631-1660 and the last section
  - packages/quereus/test/plan/window-one-sided-frames.spec.ts
  - docs/sql-select.md   # § 3.5
  - docs/window-functions.md   # § The query's final ORDER BY
  - docs/runtime.md   # § The one binding that does depend on a source-attr context
severity: wrong-result
difficulty: easy
---

# What changed

`buildSelectStmt` no longer places a `SortNode` below the `WindowNode` when a sort column is missing from the select list, and no longer switches off the sort above. `applyOrderBy` always sorts above the window's projection. A key on an unselected column reads it from the projection's live source row, because the window passes its input columns through. An aggregate query without `group by` still sorts its input rows, as documented.

`BUILTIN_SEMANTICS_EDITION` stays 2, already raised for the next release; this ticket is in its history line. The release note entry is in `.release-notes.pending.md`.

Known cost, in the release note: when the window's order and the final order agree, such a query with `limit` now reads and sorts every row.

## Review findings

**Checked**

- The implement diff, and the code around it: the aggregate phase, the window phase, `applyOrderBy`, and the comments that described the removed sort. No reference to it is left in source, tests or docs.
- 19 queries of my own against the built engine, results compared by hand: `limit`, `distinct` with a frame that reads ahead, inner and left joins sorted by the joined table's column, a correlated subquery and `collate` as the key, position plus unselected column, an unselected aggregate in a grouped query, two windows over a computed column, a CTE used twice, a view, a correlated scalar subquery and `exists` with `limit`, `union all`, a constant filter on the sort column. All correct.
- Tests: the new section covers distinct behaviour per query and none restates the implementation, so none was cut. The changed frame tests keep their expected values and only give the window an ordered source. No test was added; the review found no code defect.
- Error handling, resource cleanup and type safety: the change only removes a branch, so there is nothing new to check there.

**Found and fixed here (minor)**

- `docs/runtime.md`: the new paragraph was inserted in the middle of a list item and cut its continuation ("Aggregate query" there includes…) off from it. It also repeated the later section "The one binding that does depend on a source-attr context". The window case now stands in that section, and `docs/window-functions.md` points to it.

**Major**

- None in this change, and no new ticket. The failure of `select name from v order by lower(label)` (no window, `label` computed by the view) was reproduced, and the open ticket `bug-sorting-by-an-alias-and-an-unselected-column-fails-or-sorts-wrongly` now records it as confirmed.

**Tripwires**

- No new one. The existing `NOTE:` at the `applyOrderBy` call in `select.ts` (a buffering node between the final projection and the sort would break such keys) was extended by the implementer to window queries and is correct.

**Validation**

- `yarn workspace @quereus/quereus run lint` passes; its tests pass (11,655 passing, 23 pending). The review changed only docs and tickets, so the store and context-strict runs and the other workspaces were not repeated; the implement stage reports them passing.
