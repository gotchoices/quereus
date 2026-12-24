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

# Validation

`yarn test` (all workspaces; `packages/quereus` 11,462 passing, 23 pending), `yarn lint` and `yarn typecheck` all pass. `yarn test:store` was not run.

# For the reviewer

- With an unknown probe side, a large key side now gives a large estimate (5,000 keys gives 5,000), where join selection previously priced that side at half the 1000-row default. It is a sound upper bound, and the doc comment says so. No test measures plan choice for a large key list over a table of unknown size.
- The runtime test depends on being the first read of its tables. Adding `analyze` or a whole-table read before the measured query would hide the bug.
