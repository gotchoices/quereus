---
description: When a query keeps only the rows whose key is in a short list built at run time, and the engine does not yet know how big the table is, it forgets that the list caps the result and plans every join after it as if the whole table came through, so the first run of the query in a session reads large tables whole instead of looking up a few rows.
architecture: docs/optimizer-costing.md#statistics-abstraction
files:
  - packages/quereus/src/planner/util/key-utils.ts   # `semiJoinRowCap` (~l.375) and its doc comment: the only code change
  - packages/quereus/test/optimizer/join-row-estimates.spec.ts   # `analyzeJoinKeyCoverage: the semi-join cap (unit)` (~l.137)
  - packages/quereus/test/vtab/key-set-semi-join-runtime.spec.ts   # home for the rows-read reproduction; already imports `CountingMemoryModule`
  - packages/quereus/test/vtab/_counting-memory-module.ts   # `rowCounts`: rows pulled per table
  - docs/optimizer-costing.md   # l.259, "That cap is clamped against the heuristic rather than replacing it, so the number can only move down."
difficulty: easy
repro: verified
---

# Cause

A semi join whose probe-side join column is unique can emit at most one row per key, so the key side's row count is a proven upper bound on its output. `semiJoinRowCap` computes that bound but returns `undefined` when the PROBE side's count is `undefined`, although the bound does not depend on the probe side. The probe count is only needed for the half-the-probe heuristic the bound is clamped against.

A never-analyzed table reports `undefined`, so the semi join reports no estimate. Join selection then prices it relatively, from the 1000-row no-statistics default (`planner/util/relative-rows.ts`), and picks hash and merge joins over whole-table scans.

# Reproduced (Quereus only, on HEAD at 583517723)

Memory tables, never analyzed, wrapped in `CountingMemoryModule`: `E (id integer primary key, name text)` holding `(2, 'Template')` and N rows with ids from 100; `I (entity_id integer primary key, prototype_id integer)` holding N rows naming `E` row 2; `S (entity_id integer primary key)` holding 2.

```sql
select e.id as id, t.name as template
  from E e join I i on i.entity_id = e.id join E t on t.id = i.prototype_id join S s on s.entity_id = t.id
 where e.id in (select value from json_each(?)) and t.name in (select value from json_each(?))
 order by e.id
```

Bound to `'[103,250,390]'` and `'["Template"]'`; three rows come out in every case.

| | rows read, run 1 | rows read, run 2 |
|---|---|---|
| HEAD, N = 1,500 | E 1504, I 292, S 1 | E 6, I 3, S 1 |
| with the change below, N = 1,500 and N = 5,000 | E 6, I 3, S 3 | E 6, I 3, S 3 |

`cast(value as …)` around the listed values measures the same as the plain form, before and after. With the change the `KEY SET SEMI JOIN` estimates 10 over an `INDEX SCAN E` that still reports no count, and every join above it is an index nested loop.

# Change

Tried in the working tree, measured as above, then reverted (this was the fix stage). `packages/quereus`'s whole test suite passed with it: 11,460 passing, 23 pending. Lint and the other packages' tests were not run.

```ts
	if (joinType !== 'semi' || !probeKeyCovered) return undefined;
	if (keyRows === undefined) return undefined;
	const cap = Math.floor(keyRows);
	const heuristic = estimateJoinRows(probeRows, keyRows, 'semi');
	return heuristic === undefined ? cap : Math.min(cap, heuristic);
```

No caller needs to change. `KeySetSemiJoinNode`, the logical `JoinNode`, `BloomJoinNode` and `MergeJoinNode` all read the cap through `analyzeJoinKeyCoverage`, and `joinPhysicalRows` already prefers a proven number.

Behaviour to keep:

- Both counts known: still `min(keyRows, heuristic)`.
- Key side unknown, probe column not unique, or an `anti` join: still no cap.
- `estimateJoinRows` stays `undefined` when either side is unknown; it has no key information.

One consequence to state in the doc comment: with an unknown probe side, a large key side now gives a large estimate (5,000 keys → 5,000), where join selection previously priced that side at half the 1000-row default. It is a sound upper bound and the only number available.

# TODO

- Apply the change to `semiJoinRowCap`, and correct its doc comment: the "clamped against the heuristic … can only move DOWN" paragraph holds only when the probe side's count is known, and the last paragraph's "the clamp simply does not apply" should say that the key count then stands alone.
- Unit: in the existing semi-join cap test, let `semiCoverage` accept `undefined` counts and assert that a unique probe column with unknown probe rows and 10 keys gives 10, and that a non-unique probe column or an unknown key side still gives `undefined`.
- Reproduction: one rows-read test in `key-set-semi-join-runtime.spec.ts` using the tables and query above on their FIRST run, asserting `E` 6 and `I` 3 plus the three result rows. Do not run `analyze`, or any read of the tables, before the measured run: the first whole read teaches the engine the size and hides the bug. A few hundred rows are enough if the test fails without the change; confirm that it does.
- `docs/optimizer-costing.md` l.259: say the cap is clamped against the heuristic when the probe side's count is known, and stands alone when it is not.
- Run `yarn test`, `yarn lint` and `yarn typecheck`.
