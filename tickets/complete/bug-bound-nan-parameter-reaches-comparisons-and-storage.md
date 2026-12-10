description: Quereus says a not-a-number value sorts below every number and equals only itself, but the general-purpose value comparison instead reported it equal to every number, so queries could lose rows or return rows that do not match. The comparison now follows the documented rule, and the persistent store's sort bytes were corrected to agree with it.
architecture: docs/types.md#real
files:
  - packages/quereus/src/util/comparison.ts                    # compareNumericTotal — the engine's one numeric three-way compare
  - packages/quereus/src/types/builtin-types.ts                # compareNumericWithNulls serves INTEGER/REAL/NUMERIC
  - packages/quereus/src/types/temporal-types.ts               # TIMESTAMP's compare routed through the shared function
  - packages/quereus-store/src/common/encoding.ts              # writeSortableDouble branches NaN to a canonical all-zero key
  - packages/quereus-store/src/common/json-key.ts              # review: NOTE on why json-key cannot reach that branch
  - packages/quereus/src/util/key-serializer.ts                # review: canonicalNumeric's stale NaN NOTE replaced
  - packages/quereus/test/property.spec.ts                     # mixedValueArb widened; REAL roundtrip widened
  - packages/quereus-store/test/encoding.spec.ts               # mixed sort-order list widened; NaN key/roundtrip test
  - packages/quereus/test/logic/22-boundary-values.sqllogic    # SQL-level reproduction in the REAL boundaries section
  - docs/types.md, docs/types-ordering.md, docs/types-collations.md, docs/plugins.md
----

# What landed

One total numeric ordering, shared. `compareNumericTotal` (`packages/quereus/src/util/comparison.ts`) is the engine's only numeric three-way compare: `<`, then `>`, then a NaN arm that ranks NaN below every number and equal to itself, per `docs/types.md` REAL. It is the `StorageClass.NUMERIC` arm of `compareSqlValuesFast` and the body of INTEGER / REAL / NUMERIC's `compare` (via `compareNumericWithNulls`, which adds only `compareNulls`) and of TIMESTAMP's. The three previous copies — `compareNumbers`, `compareNumericValues`, and TIMESTAMP's inline pair — are gone. The collapse is the point: `docs/types-ordering.md` requires a type without `semanticOrdering` to have a `compare` that reproduces the storage-class ordering exactly, and two copies are how they drifted.

The store's key bytes now agree. `writeSortableDouble` (`packages/quereus-store/src/common/encoding.ts`) wrote NaN *above* `+Infinity` and scattered a negative-signed NaN mid-range. It now writes eight zero bytes for any NaN: strictly below `-Infinity`'s `000fffffffffffff`, unreachable by any non-NaN double through the transform, and one key for every NaN.

Two `NOTE:` comments sit at the comparator site: the stale one claiming NaN was unreachable is replaced, and an accepted-tradeoff note records that a bound NaN is deliberately *not* mapped to NULL the way SQLite does, with the reason and the revisit condition.

See `ticket(implement): bug-bound-nan-parameter-reaches-comparisons-and-storage` for the implementation commit.

# Validation

`yarn lint` and `yarn typecheck` clean across every workspace. `yarn test` green — the `@quereus/quereus` suite at **11316 passing, 23 pending, 0 failing**, `@quereus/store` at 475 passing, every other workspace passing (log: `tickets/.logs/review-bug-bound-nan.test.log`). The implement stage additionally recorded `yarn test:store` at 11309 passing / 0 failing and `npx tsc -b tsconfig.build.json` clean; the review pass did not re-run the store leg, since nothing in this pass touched executable code (every review edit is a comment, a document, or a new ticket).

Reproductions re-run by hand in this pass, against the built engine:

- A `real primary key` table holding NaN, `-Infinity`, `1.5` and `+Infinity` orders as NaN, `-Infinity`, `1.5`, `+Infinity`; `= 1e309` and `=` against a minted NaN each match exactly their own row; all four rows survive an in-transaction `update` and `commit`.
- A non-finite number entering a JSON value becomes JSON `null` at the boundary (`json_array` over a NaN column yields `[null]`), so no JSON node can hold one — which is what settles the json-key question below.

# Review findings

## Checked

Read the implement diff before the handoff summary. Traced every layer that can order or identify a numeric value, to see whether any still disagrees with the corrected comparator: the typed `compare`s (INTEGER / REAL / NUMERIC / TIMESTAMP / ANY), `compareSqlValuesFast` and the ORDER BY comparators built on it, the in-memory index and primary-key BTrees, the hash/set membership key (`canonicalNumeric`, `util/key-serializer.ts`), the store's key bytes (`encodeNumeric` / `writeSortableDouble` / `decodeNumeric`) and its structural JSON key (`json-key.ts` against `deepCompareJson`), the change-log codec (`util/key-tuple-codec.ts`), and `delta-executor`'s `tupleKey`. Checked store range-seek bounds for a NaN operand against the new byte order, the `-0`/`+0` interaction with the new NaN branch, and `encodeNumeric`'s residual tie-break for a NaN primary. Read every document the change touched plus the ones it should have (`docs/plugins.md`). Re-read the new and widened tests as code under review.

## Major — one defect found and filed

**`tickets/fix/bug-nonfinite-real-primary-keys-collide-in-change-log`.** `encodeKeyTuple`'s `number` arm (`packages/quereus/src/util/key-tuple-codec.ts:68`) is `'n' + JSON.stringify(value)`, which emits the literal `null` for every non-finite number — so `NaN`, `+Infinity` and `-Infinity` all encode to one element string and decode back as JS `null`. That string is the change log's row key and the deferred-constraint queue's row identity, and `checksStillDue` keeps only the latest entry per identity on the understanding that earlier entries are superseded versions of the same row. Two different rows sharing the identity therefore lose one of their deferred checks.

Reproduced: a transaction inserting a foreign-key-violating row with primary key NaN, then a satisfying row with primary key `+Infinity`, **commits successfully** and leaves the violating row in the table; the identical single-row transaction with a finite primary key raises `CHECK constraint failed: _fk_child_ref` as the control in the same run. The `NOTE:` at the site declares a NaN or infinite primary key "unreachable via real DML", which is false — `1e309` is a plain literal — so it is a stale assumption rather than an accepted tradeoff, and does not bar the filing.

This is pre-existing, not introduced here; the comparator fix is what made it worth chasing, since every other identity layer now keeps those three values apart. Filed rather than fixed because the fix changes a persisted-key encoding and its decoder together and wants the rung-2 injectivity/round-trip property over the codec, which is more than a review pass should land. Filed as its own ticket rather than as an arm of `fix/bug-store-nonfinite-real-stored-as-null` because the two are the same class at different sites, in different packages, with different fixes; the new ticket says so and names the shared lesson for `docs/types.md`.

## Minor — fixed in this pass

- **`writeSortableDouble`'s else-branch comment still read "Non-negative (incl. +0, +Inf, NaN)".** NaN now returns above it. Corrected, so the branch comment no longer contradicts the function it is in.
- **`canonicalNumeric`'s NOTE (`util/key-serializer.ts`) was stale and backwards.** It declared the hash key's NaN handling a deliberate divergence from a comparator that "treats NaN as equal to everything" — the behaviour it describes is now exactly what the corrected comparator requires, so the note argued against the invariant it was upholding. Rewritten as the agreement it is. The code was already correct; nothing changed but the comment.
- **`docs/plugins.md` documents `compareSqlValues` / `compareSqlValuesFast` for module authors and never mentioned NaN.** This pass changed that published function's answer (`compareSqlValues(NaN, 1)` was `0`, is now `-1`), and a module that hand-rolls `a < b ? -1 : a > b ? 1 : 0` will now disagree with the engine wherever a non-finite reaches a key. Added a "Note on NaN" beside the existing note on `bigint` comparisons.
- **Subject-verb agreement in the paragraph added to `docs/types-ordering.md`.**

## Tripwire recorded, not filed

**`json-key.ts`'s number leaf shares `writeSortableDouble` but its matching comparator is `deepCompareJson`, whose number arm has no NaN rule.** On paper the bytes (NaN lowest) and the comparator (NaN equal to everything) disagree. Verified unreachable instead: a non-finite number becomes JSON `null` at the JSON boundary, so no JSON node ever holds one. Parked as a `NOTE:` at `pushNumber` saying why the branch is unreachable from there and that the two must be settled together if a JSON representation ever carries non-finites — so the next reader does not "fix" `deepCompareJson` to match, or read json-key as broken.

## Considered and left alone

- **`using memory` on the new sqllogic table.** The handoff invited a reviewer to reconsider it. Kept: 14 other files in the corpus already pin a module inline, store mode only sets the *default* module so the clause is honoured in both legs, and the alternative (adding the whole file to `MEMORY_ONLY_FILES`) would cost store-mode coverage of the integer/text/blob boundaries in the same file. The comment at the site already names the blocking ticket and says to drop the clause when it lands.
- **The bigint-beside-NaN arm of `compareNumericTotal`** — the one arm whose `typeof` guard exists to stop `isNaN` throwing — is already pinned by `test/type-system.spec.ts:327-329`, pre-existing. No new test needed.
- **The REAL roundtrip property passes with or without the comparator fix**, as the handoff says. It is a widened generator on an existing property pinning a different promise (a non-finite survives insert → select), not a regression test for the ordering, and it costs no new test. Kept.
- **`bench:gate` not run**, on the implement ticket's own reasoning: the added work is two `typeof`/`Number.isNaN` tests on the branch where the old code already returned 0, against a measured ~3.14 ns numeric compare inside a ~210-226 ns per-row comparison expression. Nothing in this pass changed executable code, so there was nothing new to measure either.
- **`compareNumericTotal` is module-scoped to `util/comparison.ts`, not re-exported from the package index.** Correct — the public surface already exposes `compareSqlValues`, and widening it would be a new commitment for no caller.
- **Source hygiene.** `comparison.ts` (951 lines), `builtin-types.ts` (487) and `encoding.ts` (648) all shrank or barely moved; the new comments state constraints and consequences rather than narrating statements. `property.spec.ts` is 8344 lines, which is a standing concern for that file and not something this ticket moved.

## Empty categories

No correctness, error-handling, resource-cleanup or type-safety finding in the implement diff itself — the diff is a three-into-one collapse plus one guarded branch, both reachable arms are pinned by tests that were confirmed to fail without them, and the review's own tracing found no remaining layer that disagrees except the pre-existing one filed above. No test was cut: the three new or widened tests each pin a distinct promise (transitivity over the widened value domain, byte order across the full REAL domain, one key per NaN) and none restates the implementation or verifies a mock.
