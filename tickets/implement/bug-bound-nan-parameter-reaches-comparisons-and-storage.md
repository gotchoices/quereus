description: Quereus says a not-a-number value sorts below every number and equals only itself, but the general-purpose value comparison instead reports it equal to every number — so a query can lose rows, report rows that do not match, or give different answers depending on whether an index was used.
architecture: docs/types.md#real
files:
  - packages/quereus/src/util/comparison.ts                 # compareNumbers — arm 1, the one defective site
  - packages/quereus/src/types/builtin-types.ts             # compareNumericWithNaN / compareNumericValues — the correct implementation to share
  - packages/quereus-store/src/common/encoding.ts           # writeSortableDouble — arm 2, the key bytes that must agree
  - packages/quereus/test/property.spec.ts                  # mixedValueArb in the ordering-properties block — the generalized test to widen
  - packages/quereus-store/test/encoding.spec.ts            # "mixed int/real sort order" — the store test to widen
  - packages/quereus/test/logic/22-boundary-values.sqllogic  # REAL boundaries section — home for the SQL-level reproduction
  - docs/types.md                                           # REAL / NUMERIC sections — name the comparator the NaN rule lives in
  - docs/types-ordering.md                                  # Semantic ordering — the untyped-vs-typed agreement invariant
difficulty: medium
repro: verified
----

# What the specification already says, and what the code does

`docs/types.md` REAL and NUMERIC sections state the rule outright: *"Comparison: numeric ordering with NaN handling (NaN sorts smallest, NaN = NaN)"*. A not-a-number value (NaN) is therefore a legitimate REAL value in Quereus with a defined total order, not an impossible one. `REAL_TYPE.compare` / `NUMERIC_TYPE.compare` (`compareNumericWithNaN`, `types/builtin-types.ts`) implement that rule, and `packages/quereus/test/type-system.spec.ts:229` already pins it.

The engine's *other* numeric ordering does not. `compareNumbers` (`util/comparison.ts:235`) is `a < b ? -1 : a > b ? 1 : 0`; both relational tests are false for a NaN operand, so it reports **0 — equal** against every number. That function is the NUMERIC arm of `compareSqlValuesFast`, which is what `<`/`>`/`=`/BETWEEN/IN, DISTINCT, `ORDER BY`, `sqlValueIdentical` and `ANY_TYPE.compare` all use when no semantic-ordering type routes the comparison. `docs/types-ordering.md` "Semantic ordering" states the invariant this breaks: a type that does *not* declare `semanticOrdering` — REAL and NUMERIC do not — must have a `compare` that *"reproduces exactly"* the storage-class ordering. On NaN the two disagree, so the same column compares one way through an index or primary-key comparator and another way through an operator or a scan.

So this is not an open design question. The filed `fix/` ticket proposed mapping a bound NaN to NULL at bind time, as SQLite does; **that is declined**, because it contradicts the written specification above (and `docs/bundle.md`, which round-trips NaN as a REAL value, and `backlog/bug-sliding-window-sum-poisoned-by-non-finite-real`, which names grouped `sum` returning NaN as *the reference behaviour*). It also would not fix the bug: NaN is reachable from pure SQL with no parameter binding at all, so the comparator would still be wrong. The job is to make the general-purpose ordering implement the documented rule.

# What was measured (2026-12-09, HEAD 4e1e53c87, v6.1.1)

NaN arrives from two sources, both reproduced:

- **A bound parameter.** `db.eval('select :p is null as n, typeof(:p) as t', { p: NaN })` gives `{ n: false, t: 'real' }`, and `insert into mm values (1, :p)` into a `v real null` column stores it (`REAL_TYPE.validate` is `typeof v === 'number'`, which admits NaN, exactly as the REAL section says it should).
- **Pure SQL, no host value.** The literal `1e309` is `Infinity` (`select 1e309` returns `Infinity`), and `sum()` deliberately keeps non-finite contributions where binary `+` maps them to NULL (`docs/functions.md:201`). So `insert into n select 1, sum(x) from t` over rows `1e309` and `-1e309` stores a NaN.

With the NaN in place, the wrong answers follow from `compareNumbers` alone:

| query | before | correct (NaN smallest, NaN = NaN) |
| --- | --- | --- |
| `select distinct x from n` over NaN, 1.5, 3.5 | `NaN` — **two rows silently lost** | `NaN, 1.5, 3.5` |
| `select x from n where x = 1.5` | the NaN row *and* the 1.5 row | the 1.5 row |
| `where x = :p` (NaN), table has no NaN, scan | every non-null row | no rows |
| `where x = :p` (NaN), same predicate through a `unique (x, z)` index | no rows | no rows |
| `where x <= :p` / `x >= :p` (NaN), scan | every non-null row for both | `<=` no rows, `>=` every non-null row |
| `select id, x from u order by x` | arbitrary — the comparator is not transitive (1.5 = NaN and NaN = 3.5, but 1.5 is not 3.5), so `Array.prototype.sort` output is implementation-defined | NaN first, then ascending |
| `select distinct x` vs `group by x` over the same column | disagree (DISTINCT drops the NaN, GROUP BY keeps it) | agree |

The scan-vs-index divergence the filed ticket reports, the ORDER BY elisions it reports (the planner treating an equality on a unique column as at most one row, and an equality-bound column as a constant), and `delete from t where x = :p` deleting every non-null row on a scan are all consequences of the same non-transitive comparator: the index and primary-key comparators were already right.

**The fix was prototyped and verified.** With `compareNumbers` made total (NaN lowest, NaN = NaN), every row in the table above becomes the right-hand column, scan and index seek agree on `=`, `<`, `>`, `<=`, `>=` and BETWEEN, DISTINCT and GROUP BY agree, `min(x)`/`max(x)` give NaN/3.5, a second NaN in a `unique` or `real primary key` column is correctly refused as a duplicate, and the whole `yarn test` suite passes — **11316 passing, 0 failing** (log: `tickets/.logs/bug-bound-nan.test.log`). Nothing in the suite depends on the old behaviour. The prototype was reverted; this ticket lands it properly, with arm 2 and the tests.

# Arm 1 — one total numeric ordering, shared

`compareNumbers` and `compareNumericValues` (`types/builtin-types.ts:15`) are the same three-way numeric compare written twice, both with a "callers must handle NaN first" caveat, and `compareNumericWithNaN` wraps one of them with the NaN rule. Collapse that to **one** exported total comparator in `util/comparison.ts` and have the type layer use it, so the two orderings cannot drift apart again:

```ts
/**
 * The engine's numeric order, total over NaN: NaN sorts below every number and
 * equals itself (docs/types.md REAL). Mixed `number`/`bigint` pairs are ordered by
 * exact mathematical value — JS relational operators compare the two representations
 * without routing the bigint through `Number()`, so no precision is lost past 2^53.
 */
export function compareNumericTotal(a: number | bigint, b: number | bigint): number {
	if (a < b) return -1;
	if (a > b) return 1;
	// Neither test held: the values are equal, or an operand is NaN (both `<` and `>`
	// are false for NaN). `isNaN` throws on a bigint, hence the `typeof` guard.
	const aIsNaN = typeof a === 'number' && Number.isNaN(a);
	const bIsNaN = typeof b === 'number' && Number.isNaN(b);
	if (aIsNaN) return bIsNaN ? 0 : -1;
	return bIsNaN ? 1 : 0;
}
```

- `compareSameType`'s `StorageClass.NUMERIC` arm calls it instead of `compareNumbers`; delete `compareNumbers`.
- `compareNumericWithNaN` becomes `compareNulls` plus a call to it, and `INTEGER_TYPE.compare` the same; delete `compareNumericValues`. `builtin-types.ts` already imports from `util/comparison.js`, so no new dependency edge and no cycle.
- `TIMESTAMP`'s inline compare (`types/temporal-types.ts:312`) may stay as it is — its `validate` admits only integers and its NOTE says so — or route through the shared function for uniformity. Either is fine; do not add a NaN branch by hand.
- **Cost.** Zero added work on the `<` and `>` branches; the two `typeof`/`isNaN` tests run only where the old code returned 0. `compareSqlValuesFast`'s own NOTE measures a numeric comparison at ~3.14 ns against ~210-226 ns for one comparison expression per row, so this is far inside the 20% bench gate. No need to run `bench:gate` for it.
- Replace the stale `NOTE:` on `compareNumbers` (it claims NaN is unreachable here — it was wrong twice over, as above) and add an accepted-tradeoff note so the SQLite-style alternative is not re-filed:

```
// NOTE: accepted tradeoff — a NaN bound to a parameter is NOT mapped to NULL (SQLite
// binds a NaN double as NULL). docs/types.md REAL makes NaN a REAL value with a
// defined order, `sum()` over plus/minus Infinity mints one from pure SQL anyway, and
// NULL-ing the bind would change what such a statement returns without fixing either.
// Revisit only if that section itself changes.
```

`ANY_TYPE.compare` delegates to `compareSqlValuesFast` and needs no edit. `compareSqlValuesFast` is public API (`test/exports.spec.ts`) and its answer for a NaN operand changes — that is the bug fix, but say so in the handoff.

# Arm 2 — the store's key bytes must agree (must land with arm 1)

`writeSortableDouble` (`packages/quereus-store/src/common/encoding.ts:267`) builds the order-preserving key bytes for every numeric column in a store-backed table, and its own doc comment says the memcmp order "matches `compareNumbers`" and preserves `-Inf < … < +Inf < NaN`. **NaN sorts highest there, and the engine comparator sorts it lowest.** Computed from the transform directly: NaN gives `fff8000000000000`, `+Infinity` gives `fff0000000000000`, `1.5` gives `bff8…`, `0` gives `8000…`, `-1.5` gives `4007…`, `-Infinity` gives `000fffffffffffff`. Today nothing notices, because `compareNumbers` reports 0 for NaN and the comparison is vacuous; after arm 1 a NaN in a store-backed `real primary key` or indexed real column would physically sort last while every engine comparator says first — a range seek walking the wrong window.

So branch NaN to a canonical key below `-Infinity`'s `000fffffffffffff`:

- write the eight bytes `00 00 00 00 00 00 00 00` for any NaN. No non-NaN double transforms into that pattern (it is the flipped form of `ffffffffffffffff`, itself a NaN), it is strictly below `-Infinity`, and every NaN collapses onto the one key — which is what "NaN = NaN" requires, and also fixes a latent oddity where a negative-signed NaN encodes to `7fffffffffffffff` and sorts in the middle.
- **`decodeNumeric` needs no change**: the all-zero primary has its top bit clear, so the decoder takes the `wasNegative` arm, flips to `ffffffffffffffff`, reads NaN, and `Number.isInteger(NaN)` is false, so it returns the `number` NaN. Confirm that round-trip in the test rather than assuming it.
- Update the two doc comments that state the old order (`encodeNumeric`'s "preserves `-Inf < … < +Inf < NaN`" and `writeSortableDouble`'s), and have them name `compareNumericTotal`.
- `json-key.ts`'s number leaf shares `writeSortableDouble`; the branch is inert there (JSON holds no NaN — `prepareJsonValue` maps it to null) and needs no separate handling.
- This is the only other float key encoder in the repo: `setFloat64` appears nowhere else in `packages/` outside `dist/`.

# Tests

Widen the two existing tests that already assert the right invariants over value domains that exclude non-finites — no new test files:

- `packages/quereus/test/property.spec.ts`, the `mixedValueArb` used by the antisymmetry / reflexivity / transitivity properties over `compareSqlValues`, is built with `fc.float({ noNaN: true, noDefaultInfinity: true })`. **Drop both flags.** That generator is the generalized test for this whole class — a comparator that is not a total order fails transitivity directly — and it would have caught this. Note that reflexivity (`compare(a, a) === 0`) is exactly "NaN = NaN", which the specification requires, so the property needs no NaN special case.
- `packages/quereus-store/test/encoding.spec.ts`, "should preserve mixed int/real sort order across the type boundary", already says the encoded bytes "must memcmp in the exact order `compareNumbers` gives". **Add `NaN` at the head of its value list and `-Infinity`/`Infinity` at the ends**, and add a NaN encode/decode round-trip beside it (compare with `Number.isNaN`, not `equal`).
- The REAL roundtrip property in `property.spec.ts` also excludes NaN; widening it needs an `Object.is`-style check because chai's `equal` is `===` and `NaN !== NaN`. Do it — it pins "a NaN written to a REAL column reads back as NaN", which is what the REAL section promises and what the downstream module author needs to know.
- One SQL-level reproduction in the REAL boundaries section of `packages/quereus/test/logic/22-boundary-values.sqllogic`: mint a NaN with `sum()` over `1e309` and `-1e309`, then pin `count(distinct x)`, `select id … order by x`, `where x = <a finite value>`, and the same equality through a `unique (x, z)` index so scan and seek are both covered. A `-- params:` line is `JSON.parse`d and an expected row is parsed by `parseExactJson`, so **neither can carry a NaN literal** — assert ids, counts, `typeof(x)` and `x is null` rather than the NaN cell itself. That is why the bound-parameter form of the reproduction cannot live in sqllogic; it is covered by the property test plus the type-system assertions, so do not add a separate spec file for it.

# Docs

- `docs/types.md` REAL / NUMERIC: the line that says REAL and NUMERIC "share one comparator (`compareNumericWithNaN`, `types/builtin-types.ts`)" should name the new shared function and say that the storage-class / untyped ordering implements the same NaN rule, so the two can no longer disagree.
- `docs/types-ordering.md` "Semantic ordering": the paragraph stating that a type without `semanticOrdering` has a `compare` that reproduces the storage-class ordering is the invariant this ticket restores — add the clause that the numeric arm therefore carries REAL's NaN rule.
- `docs/types.md` "Physical representation" needs no new rule: NaN is a conforming REAL value under R2 and always was.

# Note for the downstream caller

The `fix/` ticket was filed from the lamina board (`bug-typed-real-nan-parameter-seek-throws`) expecting Quereus to map a bound NaN to NULL, which would have made lamina's NaN handling unreachable. **That is not what happens.** A module that answers seeks over a REAL column must order NaN below every number and equal to itself — the same rule `REAL_TYPE.compare` applies — so `x = <NaN>` matches only a stored NaN, `x < <NaN>` matches nothing, and `x >= <NaN>` matches every non-null row. Following the old engine comparison ("every number matches") is what diverges. Carry this into the `complete/` summary so it reaches the lamina board.

# TODO

- Add `compareNumericTotal` to `packages/quereus/src/util/comparison.ts`, route `compareSameType`'s NUMERIC arm through it, and delete `compareNumbers`.
- Route `compareNumericWithNaN` and `INTEGER_TYPE.compare` (`types/builtin-types.ts`) through it; delete `compareNumericValues`.
- Replace the stale NaN `NOTE:` at the old `compareNumbers` site, and add the accepted-tradeoff `NOTE:` declining the bind-NaN-as-NULL alternative.
- Branch NaN to the canonical all-zero primary in `writeSortableDouble` (`packages/quereus-store/src/common/encoding.ts`); update `encodeNumeric`'s and `writeSortableDouble`'s doc comments, which both state the old `… < +Inf < NaN` order.
- Drop `noNaN` / `noDefaultInfinity` from `mixedValueArb` in the ordering-properties block of `packages/quereus/test/property.spec.ts`, and widen the REAL roundtrip property with an `Object.is`-style comparison.
- Add NaN and plus/minus Infinity to the mixed int/real sort-order list in `packages/quereus-store/test/encoding.spec.ts`, plus a NaN encode/decode round-trip.
- Add the SQL-level reproduction to the REAL boundaries section of `packages/quereus/test/logic/22-boundary-values.sqllogic` (ids / counts / `typeof` only — expected JSON cannot hold NaN).
- Update `docs/types.md` REAL / NUMERIC and `docs/types-ordering.md` "Semantic ordering".
- Run `yarn test` (was 11316 passing with arm 1 prototyped) and the store encoding tests for arm 2 — `yarn workspace @quereus/quereus-store run test`; `yarn test:store` only if the encoding change needs end-to-end confirmation.
- Run `yarn lint` and `yarn typecheck`.
