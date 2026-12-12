---
description: A merge join keeps its last right-hand row installed while it pulls the next rows of its right input, so a filter inside that input can read the join's previous row instead of its own. `yarn check` fails on this in its context-strict run, which blocks the release; outside strict mode it can return wrong rows.
architecture: docs/runtime.md#invariant-source-attr-contexts-and-child-pulls
files:
  - packages/quereus/src/runtime/emit/merge-join.ts          # run loop: rightSlot.set + reactivate per emitted row (~265-280); RightRunCursor.rowsFor pulls the right input (~97, nextRight ~130)
  - packages/quereus/src/runtime/context-helpers.ts          # createRowSlot: set / reactivate / close (~140-185)
  - packages/quereus/src/runtime/emit/aggregate.ts           # tear-down-before-pull precedent
  - packages/quereus/src/runtime/emit/window.ts              # demote()/promote() precedent
  - packages/quereus/test/logic/07.7.7-join-source-scope-shadowing.sqllogic  # the failing file
  - docs/runtime.md                                          # § Invariant: source-attr contexts and child pulls
difficulty: medium
repro: verified
---

# What happens

`yarn check` fails in `test:context-strict`, one failure:

```
File: 07.7.7-join-source-scope-shadowing.sqllogic
QuereusError: context-strict: stale-shadow on column v (attr#86). The attribute index still points at
the context installed by attrs=[85,86] (stale row), but a strictly-newer row was set on the context
installed by attrs=[85,86]. ... Reading operator: ColumnReference#688.
  at evaluatePredicate (runtime/emit/filter.ts:26)
  at RightRunCursor.nextRight (runtime/emit/merge-join.ts:130)
  at RightRunCursor.rowsFor (runtime/emit/merge-join.ts:97)
  at run (runtime/emit/merge-join.ts:239)
```

Reproduce from `packages/quereus`: `node test-runner.mjs --context-strict --grep "07.7.7"` (fails every run). Memory and store modes pass; only the strict assertion sees it.

# Cause

This is the operator-shadows-child direction of the invariant in `docs/runtime.md`. For each emitted row the run loop does `rightSlot.set(rightRow)` and `rightSlot.reactivate()`, so the join's right-row context wins the right input's attribute IDs. When the next left row needs a new run, `RightRunCursor.rowsFor` pulls the right input with that context still winning. A `Filter` directly in the right input (here a residual on `t1.v`) then resolves `v` against the join's previous right row, not the row it is filtering.

# How it arrived

Bisected from `c1b4e7be3` (pass) to `25e2b6164` (fail): first bad commit is `ticket(implement): exact-row-counts-of-small-tables-are-recorded`. That change does not touch merge join; exact row counts make the planner choose a merge join for a statement in this file. The latent defect is from `ticket(implement): merge-join-streams-its-right-input`, which made the right input stream instead of being read whole up front (before that, every right pull finished before any right row was installed).

# Expected

Release the right-row context before any pull of the right input (tear-down-before-pull, as `emit/aggregate.ts` and `emit/window.ts` do), and re-claim it per emitted row as now. `07.7.7` passes under `--context-strict`; `yarn check` passes.

Add a case that fails without the fix in memory mode too, if one exists: a merge join whose right input carries a filter on a column the join outputs, with runs spanning several left keys. If no non-strict wrong result can be produced, say so in the ticket and rely on the strict run.

Check the other streaming joins that read one input ahead (any that hold a lookahead row and pull mid-emit) for the same pattern.
