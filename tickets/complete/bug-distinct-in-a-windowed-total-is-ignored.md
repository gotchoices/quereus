---
description: `count(distinct x) over (…)` counted repeated values too, and `sum` and `avg` added them again, with no error. Windowed totals now read each value once, as the grouped form does.
architecture: docs/window-functions.md
files:
  - packages/quereus/src/runtime/emit/window.ts   # `distinctComparators` in `emitWindow`; `seen` in `computeAggregateFunction`
  - packages/quereus/src/runtime/emit/aggregate-setup.ts   # `argComparator`, now exported
  - packages/quereus/src/schema/derivation-stamp.ts   # history line only
  - packages/quereus/test/logic/07.5-window.sqllogic   # last section
  - packages/quereus/test/window-aggregate-equivalence.spec.ts
  - docs/window-functions.md, docs/functions.md, docs/sql-functions.md
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What changed

- `emitWindow` builds one comparator, once per emit, for each aggregate called with DISTINCT: the one the grouped form uses (declared type and collation of the argument).
- `computeAggregateFunction` keeps a new `createValueSet` for each row's frame and skips a value already in it, before `step` and before the row count goes up.
- The streaming path is unchanged. `rule-monotonic-window` declines every call with DISTINCT.
- `BUILTIN_SEMANTICS_EDITION` stays at 2, which an earlier change already raised for the coming release; this ticket is added to that history line.

# Known limits

- DISTINCT on ranking, navigation and value functions (`row_number`, `lag`, `first_value`, …) is still accepted and ignored; `docs/window-functions.md` says so.
- In an untyped column an integer and an equal REAL past 2^53 are one value, and the first one read is kept, so the result type of `sum(distinct …)` can depend on row order. The grouped form does the same.

## Review findings

Read: the diff of `ticket(implement): bug-distinct-in-a-windowed-total-is-ignored`, the whole buffered path in `window.ts`, `aggregate-setup.ts`, `value-set.ts`, the window building code and the streaming rule's handling of DISTINCT.

**Found in this change: nothing to fix.** No code, test or document was edited in review, and no ticket was filed.

- **Correctness.** Checked with a temporary script, since deleted, comparing windowed with grouped results: `collate nocase` written in the call, JSON with reordered keys, and an untyped column holding `1`, `1.0`, `'1'` and `true` all agree. Also right: a RANGE frame with offsets, a correlated subquery as the argument, DISTINCT and plain totals in one expression, `select distinct` on top, and a view, whose saved text keeps `distinct`.
- **A DISTINCT call with no argument, or several.** The comparator covers only the first argument. This is safe: `count(distinct *)`, `count(distinct)` and `count(distinct a, b)` are all refused before they run, windowed or grouped.
- **Reuse and resources.** The comparator is the grouped form's own, so the two cannot differ. It is built once per emit; the set is local to one frame and needs no cleanup.
- **Tests.** Kept as they are: the logic section reproduces the bug and fixes the results by hand, and the property test compares with the grouped form. Neither repeats the implementation. None added, as no defect or unverified contract was found.
- **Documents.** The three edited ones match the behaviour. `docs/sql-select.md` and `docs/optimizer-streaming.md` say nothing about DISTINCT in a window that needed changing.
- **Cost.** Each row builds its frame's set again, on top of a frame walk that is already repeated for each row. Not measured. `bug-a-windowed-total-takes-four-times-as-long-for-twice-the-rows` (in `implement/`) already covers it and names the set, so no new ticket and no tripwire comment.

**Seen, not caused by this change** (both happen without DISTINCT too):

- A window function in the final `order by` fails with "No emitter registered for WindowFunctionCall". Already filed: `bug-a-window-function-outside-the-select-list-fails-with-an-internal-error` (backlog).
- An aggregate written out as a window argument, `count(sum(x)) over ()`, is refused with a clear message. Existing logic tests expect that refusal for aggregates in a window.

**Validation.** `yarn test` over all packages passes (`@quereus/quereus`: 11,692 passing, 23 pending). `@quereus/quereus` lint and typecheck are clean. `07.5-window.sqllogic` also passes in store mode; the rest of the store-mode run was not done, because the change does not touch storage.
