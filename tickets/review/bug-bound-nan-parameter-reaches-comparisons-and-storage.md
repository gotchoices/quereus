description: Quereus says a not-a-number value sorts below every number and equals only itself, but the general-purpose value comparison instead reported it equal to every number, so queries could lose rows or return rows that do not match. The comparison now follows the documented rule, and the persistent store's sort bytes were corrected to agree with it.
architecture: docs/types.md#real
files:
  - packages/quereus/src/util/comparison.ts                    # new exported compareNumericTotal; compareNumbers deleted
  - packages/quereus/src/types/builtin-types.ts                # compareNumericWithNulls now serves INTEGER/REAL/NUMERIC; compareNumericValues deleted
  - packages/quereus/src/types/temporal-types.ts               # TIMESTAMP's inline compare routed through the shared function
  - packages/quereus-store/src/common/encoding.ts              # writeSortableDouble branches NaN to a canonical all-zero key
  - packages/quereus/test/property.spec.ts                     # mixedValueArb widened; REAL roundtrip widened
  - packages/quereus-store/test/encoding.spec.ts               # mixed sort-order list widened; new NaN key/roundtrip test
  - packages/quereus/test/logic/22-boundary-values.sqllogic    # SQL-level reproduction in the REAL boundaries section
  - docs/types.md, docs/types-ordering.md, docs/types-collations.md
----

# What changed

**One total numeric ordering, shared.** `compareNumericTotal` (exported from `packages/quereus/src/util/comparison.ts`) is now the engine's only numeric three-way compare: `<`, then `>`, then a NaN arm that ranks NaN below every number and equal to itself, per `docs/types.md` REAL. It is the `StorageClass.NUMERIC` arm of `compareSqlValuesFast` and the body of INTEGER / REAL / NUMERIC's `compare` (via `compareNumericWithNulls`, which adds only `compareNulls`) and of TIMESTAMP's. The three previous copies — `compareNumbers`, `compareNumericValues`, and TIMESTAMP's inline pair — are gone. That collapse is the point: `docs/types-ordering.md` requires a type without `semanticOrdering` to have a `compare` that reproduces the storage-class ordering exactly, and two copies are how they drifted.

`compareNumericWithNaN` was renamed to `compareNumericWithNulls` (it now serves INTEGER too, where the NaN arm is inert) and the docs that named the old function were updated.

**The store's key bytes now agree.** `writeSortableDouble` (`packages/quereus-store/src/common/encoding.ts`) wrote NaN *above* `+Infinity` and scattered a negative-signed NaN mid-range. It now writes eight zero bytes for any NaN: strictly below `-Infinity`'s `000fffffffffffff`, unreachable by any non-NaN double through the transform, and one key for every NaN (which is what "NaN = NaN" requires). `decodeNumeric` needed no counterpart — the all-zero primary takes its `wasNegative` arm and reads back a `number` NaN — and that is asserted, not assumed.

**Two `NOTE:` comments at the comparator site.** The stale one claiming NaN was unreachable is replaced, and an accepted-tradeoff note records that a bound NaN is deliberately *not* mapped to NULL the way SQLite does, with the reason and the revisit condition.

# How to validate

`yarn test` → **11316 passing, 23 pending, 0 failing** (log: `tickets/.logs/bug-bound-nan.test.log`).
`yarn test:store` → **11309 passing, 30 pending, 0 failing** (log: `tickets/.logs/bug-bound-nan.test-store.log`).
`yarn lint` and `yarn typecheck` clean. `npx tsc -b tsconfig.build.json` clean.

Each new or widened test was confirmed to FAIL with the fix temporarily reverted, then to pass with it restored:

| test | what it verifies | failed without the fix |
| --- | --- | --- |
| `property.spec.ts` → "should maintain transitivity" (`mixedValueArb` widened) | the generalized guard for this whole class: a comparator that calls NaN equal to every number is not transitive | yes |
| `encoding.spec.ts` → "should preserve mixed int/real sort order across the type boundary" (NaN and ±Infinity added at the ends) | store key bytes memcmp in `compareNumericTotal` order across the full REAL domain | yes — "NaN should sort before -Infinity" |
| `encoding.spec.ts` → "collapses every NaN to one key and roundtrips it as NaN" (new) | one key per NaN including a negative-signed one, and decode returns NaN | yes — "every NaN must share one key" |
| `22-boundary-values.sqllogic` → REAL boundaries, NaN block (new) | the user-visible symptoms: DISTINCT count, GROUP BY agreeing with DISTINCT, `order by`, `=` on a scan, `=` through a `unique (val, grp)` index, `<` and `>=` | yes |
| `property.spec.ts` → "should roundtrip REAL values" (non-finites added) | a NaN written to a REAL column reads back as NaN (`docs/types.md` REAL's own promise) | **no** — see gaps |

`mixedValueArb` draws NaN and ±Infinity as explicit `fc.constantFrom` constants rather than by dropping `noNaN`. Dropping the flag alone leaves `fc.float` generating NaN in ~1 of 400 draws, which the 6-way `oneof` thins to ~1 in 2400 — measured, and too rare to pin the property. The comment in the file says so.

Reproductions worth re-running by hand, both verified against the LevelDB store module as well as memory:

- `create table pk (val real primary key, tag text)` with `-1e309`, `1.5`, `1e309` → `order by val` gives neginf, mid, posinf. The NaN variant sorts first.
- A second `(NaN, <same grp>)` row is refused as a duplicate by a `unique (val, grp)` index on a memory table.
- `select distinct x`, `group by x`, `min`/`max` and `order by` all agree over a column holding a NaN.

# Known gaps and things to look at

- **`compareSqlValuesFast`'s answer for a NaN operand changed.** It is public API (`test/exports.spec.ts` pins its export). This is the fix, not a regression, but it is a behaviour change at a published surface: `compareSqlValues(NaN, 1)` was `0` and is now `-1`, and `sqlValueIdentical(NaN, 1)` was `true` and is now `false`. Nothing in either suite depended on the old answer.
- **The REAL roundtrip property passes with or without the comparator fix.** It pins a separate promise (a NaN survives insert → select), not the ordering, so do not read it as a regression test for arm 1. Widening it was still worth it — it is what a downstream module author needs to know.
- **A second, pre-existing defect was found during implementation and is filed, not fixed:** `tickets/fix/bug-store-nonfinite-real-stored-as-null`. A store-backed row loses every non-finite REAL on write — `serializeRow`'s JSON `replacer` has markers for `bigint` and `Uint8Array` but none for a non-finite `number`, so `JSON.stringify` emits literal `null`. Verified with no NaN in play: `insert into r values (1, 1e309)` into a store-backed `real null` column reads back NULL, while a memory table returns `Infinity`. In a `real not null` column the insert is accepted and the row then holds NULL while the planner's fold of `is null` answers `false`. This is **why the new sqllogic block declares its table `using memory`** — the only non-default module in that file, with a comment naming the ticket and saying to drop the clause once it lands. Store-mode byte-level agreement is covered instead by the two `@quereus/store` encoding tests above. A reviewer may reasonably want that `using memory` reconsidered; the alternative was adding the whole file to `MEMORY_ONLY_FILES`, which would have cost its store-mode coverage of the integer/text/blob boundaries.
- **`bench:gate` was not run,** on the ticket's own instruction. The added work is two `typeof`/`Number.isNaN` tests on the branch where the old code already returned 0 — nothing on the `<` / `>` branches — against `compareSqlValuesFast`'s own measured ~3.14 ns numeric compare inside a ~210-226 ns per-row comparison expression. If you disagree with that reasoning, the gate is the check.
- **TIMESTAMP's compare was routed through the shared function** even though its `validate` admits only integers, so its NaN arm can never fire. The ticket permitted either; the DRY reading won. Its comment says the arm is inert.
- **The R2 per-declared-type property (`property.spec.ts`, "Per-declared-type representation") still excludes non-finites** from its REAL and NUMERIC generators. Deliberately out of scope — it round-trips all nine builtin types in one row and widening it is a separate judgement about what R2 asserts, not about this comparator.
- **Docs touched beyond the two the ticket named:** `docs/types-collations.md` line 23 had a `compareNumbers` call in an illustrative `LogicalType` snippet, and `docs/types.md` line 418 named `compareNumericValues`. Both referenced functions that no longer exist.
