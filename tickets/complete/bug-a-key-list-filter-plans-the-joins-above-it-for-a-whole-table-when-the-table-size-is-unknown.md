---
description: When a query keeps only the rows whose key is in a short list built at run time, and the engine did not yet know how big the table was, it planned every later join as if the whole table came through; it now uses the length of the list as the limit, so the first run looks up a few rows instead of reading large tables whole.
architecture: docs/optimizer-costing.md#statistics-abstraction
files:
  - packages/quereus/src/planner/util/key-utils.ts   # `semiJoinRowCap` and its doc comment: the only code change
  - packages/quereus/test/optimizer/join-row-estimates.spec.ts   # `analyzeJoinKeyCoverage: the semi-join cap (unit)`
  - packages/quereus/test/vtab/key-set-semi-join-runtime.spec.ts   # `joins above a key list over a table of unknown size`; `allRows` gained an optional `params`
  - docs/optimizer-costing.md   # l.259, the sentence on clamping the cap
difficulty: easy
repro: verified
---

# What was wrong

A semi join whose probe-side join column is unique emits at most one row per key, so the key side's row count bounds its output whatever the probe side's size. `semiJoinRowCap` returned `undefined` when the probe side's count was `undefined` (a never-analyzed table). Join selection then fell back to its 1000-row default and chose hash and merge joins over whole-table scans.

# What changed

`semiJoinRowCap` now needs only the key side's count. With both counts known the result is still the smaller of the key count and the half-the-probe heuristic. With the probe count unknown, the key count is returned alone. An unknown key side, a non-unique probe column, or an `anti` join still gives no cap. No caller changed.

The doc comment and `docs/optimizer-costing.md` l.259 now say when the clamp applies and when the key count stands alone.

# Tests

- `join-row-estimates.spec.ts`, "caps at the key side alone when the probe size is unknown": unique probe column, unknown probe rows and 10 keys gives 10; a non-unique probe column or an unknown key side gives `undefined`.
- `key-set-semi-join-runtime.spec.ts`, "look up the listed rows on the first run instead of reading whole tables": a four-way join with two `json_each(?)` lists over 500-row, never-analyzed tables. It checks the three result rows, and that 6 rows of `E` and 3 of `I` are read on the first run.

Both were run before the change and failed: the unit test got `undefined`, and the runtime test read 504 rows of `E`. Both pass with it.

## Review findings

**Checked**

- *Soundness of the bound.* Each surviving probe row has a distinct key that must appear on the key side, so the count of the probe side never enters the argument. This also holds for a multi-column join key and with a residual condition, which only removes rows. The callers' restriction to equalities that compare by exact value is unchanged.
- *Callers.* All four (`JoinNode`, `BloomJoinNode`, `MergeJoinNode`, `KeySetSemiJoinNode`) pass the result through `joinPhysicalRows`; none relied on "unknown probe side means no cap". The other arms of `analyzeJoinKeyCoverage` (inner, left, right) already use a single known side, so the same gap does not exist there.
- *Large key list over a table of unknown size*, which the implementer left unmeasured. A throwaway script joined two never-analyzed 6,000-row tables, filtered by an analyzed key table, on a build without the change and on the current source. With 400 and 5,000 keys the plan has the same shape in both (merge join over ordered scans). With 10 keys the merge join over a whole scan becomes a nested-loop join with a primary-key seek, as intended.
- *Tests.* The unit test pins the new branch and its two refusals; the runtime test is the bug's reproduction. Neither is redundant. The comment in the runtime test already warns that it must be the first read of its tables.
- *Docs.* `docs/optimizer-costing.md` and the doc comment match the code. `docs/progressive-optimizer.md` §3.4 also discusses tables of unknown size, but only what is learned from executions, so it needs no edit.
- *Error handling, resource cleanup, type safety.* Nothing to find: the change is a pure function over two optional numbers, and the new test closes its database in `finally`.

**Found**: no defects, major or minor. No code was changed, no ticket filed and no tripwire recorded.

**Validation**: `yarn test` (all workspaces; `packages/quereus` 11,462 passing, 23 pending), `yarn lint` and `yarn typecheck` all pass. `yarn test:store` was not run: the change is in row estimation and does not touch the store.
