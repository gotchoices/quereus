description: A query that keeps only the rows whose id appears in a list built at run time reads the whole table whenever the list's type is unknown in advance, unless the caller writes the type out by hand. Teach the planner to look those ids up directly anyway, dropping only the list members that could never match anything in the column.
architecture: docs/optimizer-rules.md
difficulty: medium
files:
  - packages/quereus/src/planner/rules/access/rule-key-set-seek.ts   # `resolveSeekColumns` ~l.296-366 — the gate; `SeekColumns`; `planPushdown` fills the new pushdown field
  - packages/quereus/src/types/builtin-types.ts                     # `sharesSeekKeySpace` ~l.432-486 — the new sibling predicate goes here
  - packages/quereus/src/types/index.ts                             # re-exports `sharesSeekKeySpace`; add the new one
  - packages/quereus/src/util/comparison.ts                         # private `StorageClass` enum + `getStorageClass` ~l.171-198 — export both
  - packages/quereus/src/planner/nodes/key-set-semi-join-node.ts     # `KeySetPushdown` ~l.135-154 — new field
  - packages/quereus/src/runtime/emit/key-set-semi-join.ts           # `run()` ~l.196-235 — filter the seek key list
  - packages/quereus/src/planner/rules/subquery/rule-subquery-decorrelation.ts # `extractUncorrelatedIn` ~l.354 — the coercion/equi-pair argument this plan rests on (read only)
  - packages/quereus/test/optimizer/key-set-seek.spec.ts             # `cross-type numeric seek keys` describe ~l.223 — new sibling describe
  - packages/quereus/test/logic/08.4-key-set-semi-join.sqllogic      # row-level proof on both backends
  - docs/types.md                                                   # § "The numeric seek key space" ~l.408
  - docs/optimizer-rules.md                                         # `ruleKeySetSeek` entry, l.40
  - docs/optimizer.md                                               # the key-space clause in the IN-predicate bullet, l.119
----
**Decided Nathan Allan, 2026-12-13:** option A — the engine converts each untyped key the way `=` compares values, so an uncast list looks up directly and callers write no casts. Accepted "on the condition that it is in the spirit of The Third Manifesto": the access path must return exactly what the existing `=` returns, so that a query's plan no longer depends on whether the caller spelled a cast; each key converts by the same rules `=` applies, and a key no target value can equal is dropped, never truncated or forced into the column type.

# What the research found, and what it changes about option A

The blocked ticket assumed that `=` between an `INTEGER` column and an `ANY` key compares a numeric-looking string as a number, so that a raw-value seek would under-fetch unless each key were converted. **That assumption is wrong**, and correcting it makes the decided option much smaller than the ticket imagined.

`150 = '150'` is indeed `true` — but only because both operands have *declared* types (`INTEGER` and `TEXT`) and plan-build wraps the text side in a synthetic cast (`crossTypeCoercion`, `types/comparison-coercion.ts`). An `ANY` operand gets no such cast: `ANY_TYPE` declares neither `isNumeric` nor `isTextual` nor `normalizeComparand`, so `crossTypeCoercion(INTEGER, ANY)` returns `null` and the comparison falls to `compareSqlValuesFast`, which ranks by storage class. Measured:

```
select (150 = '150')                                            → true
select id from t where id = (select value from json_each('["150"]'))   → (no rows)
select id from t where id in (select value from json_each('["150","151"]')) → (no rows)
select id from t where id in (select value from json_each('[150,151]'))     → 150, 151
```

So for an untyped key list the conversion `=` applies is the **identity**, and the honest reading of the decision — "each key converts by the same rules `=` applies" — is: pass the keys through raw, exactly as the rule already does for every other admitted pair, and admit the pair. The answers do not change at all; only the access path does. That is precisely the physical-data-independence property the decision asked for: today `where id in (select value from json_each(?))` reads the whole table and `where id in (select cast(value as integer) from json_each(?))` seeks, while the two spellings keep their own (different, and separately correct) answers. After this change both spellings seek, and both keep their own answers.

## Why pass-through is sound: every pair that reaches this gate is one `=` does not convert

`extractEquiPairs` (`planner/rules/join/equi-pair-extractor.ts`, ~l.206) accepts an equi-pair only when **both sides are bare `ColumnReferenceNode`s**. The two paths that mint the semi join this rule rewrites both reconcile their operands through `crossTypeCoercion` first — `extractUncorrelatedIn` and `extractInCorrelation` in `rule-subquery-decorrelation.ts` — and a synthetic cast on either side then fails that equi-pair gate and sends the conjunct to the runtime set probe instead. The decorrelation site already says so in its own comment: *"When a cast IS inserted … the wrapper fails the equi-pair gate below and the conjunct declines to the set-probe path … a hash join keyed on the RAW values would rank a number against a numeric-looking string by storage class and match nothing, disagreeing with every other spelling of the comparison."*

Confirmed by measurement: with a `TIMESTAMP` target column (which *does* carry `normalizeComparand`, so `=` converts an `ANY` operand to it) the `IN` never decorrelates at all — it stays an `InNode` on the set-probe path, at 2 rows and at 400 rows — and the explicit `EXISTS` spelling renders as `cast(je.value as timestamp) = ts.t`, i.e. a residual, not an equi-pair.

Therefore every equi-pair arriving at `resolveSeekColumns` compares raw values by storage class (modulo collation and semantic ordering, each gated separately and unchanged by this work) — which is exactly what the probe serializer does (`util/key-serializer.ts` tags by storage class: `n:` / `s:` / `x:` / `o:`) and exactly what a raw-value seek does.

## Why a per-key drop is still required: the index comparators are not total across storage classes

The real hazard the current refusal happens to prevent is not an under-fetch from a missing conversion. It is that a declared column's in-memory BTree is ordered by **that column's own type `compare`**, and those comparators are not total when handed a value from another storage class. Measured:

```
INTEGER_TYPE.compare('abc', 1) === 0      INTEGER_TYPE.compare('abc', 2) === 0      INTEGER_TYPE.compare(1, 2) === -1
TEXT_TYPE.compare(1, '1')     === 0       TEXT_TYPE.compare(1, '2')     === -1
BLOB_TYPE.compare(1, bytes)   === 0
```

`seekKeysInWalkOrder` (`vtab/memory/layer/scan-layer.ts`, ~l.44) sorts a multi-seek's keys under that comparator and then **drops each key the comparator calls equal to the one before it**. Hand it `[1, 'abc', 2]` against an `INTEGER` column and the adjacent-equality dedup drops the legitimate key `2` — a genuine under-fetch, which the probe cannot repair. (The store backend sorts and dedups by *encoded bytes*, a total order, so it is not exposed; the isolation overlay's ascending-merge assumption is, for the same reason as the memory layer.)

So the drop the decision stipulates is load-bearing, and its predicate is the one the decision words: **a key no target value can equal is dropped.** Under raw storage-class equality a key can only equal values of its own storage class, and a declared column holds only values of its type's class — enforced on the write path (measured: `insert into t(id integer) values ('150')` stores the integer 150, `values (true)` stores 1, `values ('abc')` fails with "Cannot convert 'abc' to INTEGER"; a `TEXT` column stores `42` as `'42'`). The same premise already underpins the index itself, whose comparator (above) is not even a total order over non-conforming values.

## Shape of the change

One new predicate next to `sharesSeekKeySpace`, answering "which storage class must every value of a column declared this type belong to":

```ts
// types/builtin-types.ts
/**
 * The storage class every value of a column declared `type` must belong to — `'every'`
 * for ANY, whose values may be of any class, and `undefined` when the engine does not
 * vouch for the type.
 */
export function declaredValueClass(type: DeepReadonly<LogicalType>): StorageClass | 'every' | undefined;
```

Recognising, by NAME: `INTEGER` / `REAL` / `NUMERIC` → `NUMERIC`; `TEXT` → `TEXT`; `BLOB` → `BLOB`; `ANY` → `'every'`; everything else → `undefined`. By name rather than by singleton identity because a schema round-tripped through persistence may hold a non-singleton instance (the caveat already recorded on `textCoercionTarget`), and an identity miss here would silently cost the optimization on exactly the store-backed tables that want it most. `BOOLEAN` stays out deliberately, carrying forward the exclusion `sharesSeekKeySpace` already documents: `BOOLEAN_TYPE.compare` ranks by `a === b`, so a memory BTree over a boolean column is ordered by a comparator the probe side does not share. Every plugin type and every semantic-ordering or `normalizeComparand`-bearing type is out for the reason stated above — their `compare` / conversion is their own.

`StorageClass` and `getStorageClass` are currently private to `util/comparison.ts`; export both rather than restating the class split (DRY — `getStorageClass` is the one place that folds `boolean` and `bigint` into `NUMERIC`).

The gate in `resolveSeekColumns` then reads:

```ts
const valueClass = declaredValueClass(targetType.logicalType);
if (!sharesSeekKeySpace(targetType.logicalType, keyType.logicalType)) {
    // An untyped side: `=` applies no conversion to such a pair, so a raw-value seek
    // is exactly the comparison — provided the runtime drops keys outside the target's
    // own value class, which `valueClass` must therefore name.
    const untyped = targetType.logicalType.name === ANY_TYPE.name
        || keyType.logicalType.name === ANY_TYPE.name;
    if (!untyped || valueClass === undefined) { log('decline: …'); return null; }
}
```

and `SeekColumns` / `KeySetPushdown` carry `seekKeyClass: StorageClass | undefined` (`undefined` ⇔ `'every'` or an unvouched type ⇒ the runtime filters nothing). Computing it for *every* admitted pair, not just the untyped ones, keeps one runtime code path: for a well-typed pair the filter is a no-op by construction, and for a pair whose type the engine does not vouch for it is absent, so no behaviour changes anywhere the rule fires today.

At runtime (`emitKeySetSemiJoin`'s `run`), after the key source is drained and the empty-probe early return:

```ts
const seekable = seekKeyClass === undefined
    ? [...seekByProbe.values()]
    : [...seekByProbe.values()].filter(v => getStorageClass(v) === seekKeyClass);
if (seekable.length === 0) return;   // no key can equal any value this column holds
```

then `withinBreakEven`, `seekBeatsStoppingWalk` and the stamped key list all read `seekable.length` instead of `probe.size` — the seek issues that many keys, so that is the count the module priced. The probe set itself is untouched: it still holds every drained key and still runs over every target row.

The all-dropped early return skips opening the target entirely, which is correct for the same reason the drop is (no row of a `T`-declared column can equal a key outside `T`'s class) and mirrors the existing `probe.size === 0` return a few lines above. It is a real improvement on the mistake case: `where id in (select value from json_each('["150"]'))` reads nothing instead of reading the whole table to return nothing.

## What is NOT in scope

`index-nested-loop`'s `resolvePairs` gates on the same `sharesSeekKeySpace` and also declines an untyped key, so `join json_each(?) je on t.id = je.value` still walks. Its keys are per-outer-row dynamic values rather than a materialized list, so the drop would have to happen inside the per-row seek construction — a different change, parked as `feat-index-nested-loop-declines-untyped-outer-keys`. The shape that matters to the caller who asked for this is `in (select value from json_each(?))`, which this ticket covers.

# Edge cases & interactions

Each case below names how it is verified. Most are settled by the class predicate itself (a type-level argument) rather than by a test — see *Tests must pay for themselves*.

- **A boolean key against a numeric target must be KEPT, not dropped.** `json_each('[true]')` yields `true`, which the probe canonicalizes to `n:1` and which therefore matches a stored `1` — measured: `where id in (select value from json_each('[true]'))` returns the row with `id = 1` today. `getStorageClass(true)` is `NUMERIC`, so the filter keeps it, and `INTEGER_TYPE.compare(true, 1) === 0` / `compare(true, 2) === -1` (measured) means the seek lands correctly. *Verified by: the class predicate (boolean folds into NUMERIC in `getStorageClass`) plus the measured comparator; add a row assertion in the sqllogic file, it is one line.*
- **A NaN key must not be dropped.** `getStorageClass(NaN)` is `NUMERIC`, so the existing NOTE on `resolveSeekColumns` (NaN keys are sought, never dropped, because a REAL/NUMERIC column can hold one) stays true unchanged. *Verified by inspection; the existing NOTE must be left in place.*
- **A bigint key past 2^53** is `NUMERIC` and keeps the exact-magnitude behaviour `sharesSeekKeySpace` documents. *By inspection.*
- **An object-class key** (`json_each('[[1,2]]')` yields a JS array) is `OBJECT`: dropped for a typed target (where `=` would call it unequal to every stored value), kept for an `ANY` target — which is today's behaviour, since `ANY`-vs-`ANY` is already admitted by the name-equality arm of `sharesSeekKeySpace`. *By inspection.*
- **Every key dropped** ⇒ the early return, no target open, no rows. *Verified by a sqllogic query (`'["abc"]'` against an INTEGER column ⇒ no rows).*
- **A mixed-class key list must not lose a good key** — the non-transitive-comparator hazard above. *This is the sharp edge: verified by a sqllogic row assertion on `'[1,"abc",2]'`, which must return the rows for 1 and 2 on both backends.*
- **An `ANY` target column against a typed key list** (the symmetric arm, e.g. `any_col in (select id from t)`) is newly admitted with no filter. The `ANY` column's BTree is ordered by `ANY_TYPE.compare` = `compareSqlValuesFast`, total across storage classes, so a typed key seeks exactly its own class's window. Already the behaviour for `ANY`-vs-`ANY`, which measurably works today (a 402-row `v any primary key` table seeks correctly for numeric, text and boolean keys). *By inspection plus the existing ANY-vs-ANY behaviour.*
- **Collation.** `effectiveCollationOfTypes` resolves an untyped pair to the typed side's declared collation — measured: `(TEXT/NOCASE, ANY)` → `NOCASE`, `(INTEGER, ANY)` → `BINARY` — so the existing cover gate (`classifyConstraintCover`, `MISMATCH_UNSAFE` declines) sees the same collation it would for a typed pair and needs no change. *By inspection; measured for the two pairs above.*
- **`BOOLEAN` target columns stay declined**, carrying the existing deliberate exclusion forward. *By construction — `declaredValueClass(BOOLEAN)` is `undefined`.*
- **Semantic-ordering and `normalizeComparand` target types** (TIMESPAN, JSON, DATE/TIME/DATETIME/TIMESTAMP) cannot reach the gate as an equi-pair at all (the coercion cast, or `semanticOrderingsAgree`, demotes them to the residual), AND are excluded by `declaredValueClass`. Two independent reasons; keep both, and say so at the predicate. *By inspection of `extractEquiPairs` / `crossTypeCoercion`, measured for TIMESTAMP.*
- **The merge anchor's key-source-estimate gate** compares a plan-time row estimate against the seek threshold; the post-filter key count is not knowable at plan time, so that gate keeps comparing the unfiltered estimate. It can then only decline a rewrite that would have been cheaper — an optimization, never a row, which is what its own NOTE already says. *By inspection.*
- **The break-even** is solved at plan time from the module's cost at 2 and `RUNTIME_SET_MAX_KEYS` keys; only the runtime's `push` comparison moves to the filtered count. *By inspection.*
- **`rule-select-access-path`'s literal-`IN` arm** is untouched: a literal list carries declared types and goes through plan-time coercion, so it never sees an untyped key. *By inspection.*
- **The store backend** sorts multi-seek windows by encoded bytes (a total order) and dedups on the encoding, so it was never exposed to the comparator hazard; the drop additionally saves it from encoding keys whose windows are provably empty. *By inspection of `store-table-scan.ts` ~l.1134, l.1232; exercised end-to-end by `yarn test:store` on the sqllogic file.*

# TODO

## Phase 1 — the predicate

- Export `StorageClass` and `getStorageClass` from `packages/quereus/src/util/comparison.ts` (both currently private). No behaviour change; `compareSqlValuesFast` keeps using them as it does.
- Add `declaredValueClass` to `packages/quereus/src/types/builtin-types.ts`, directly after `sharesSeekKeySpace`, with the docstring carrying: the name-matching rationale, the `BOOLEAN` and plugin-type exclusions (cross-referencing `sharesSeekKeySpace`'s own paragraph rather than restating it), and the premise it rests on (a declared column holds only values of its type's class, enforced on the write path, and already assumed by the index comparator).
- Re-export it from `packages/quereus/src/types/index.ts` next to `sharesSeekKeySpace`.

## Phase 2 — the gate and the pushdown

- In `rule-key-set-seek.ts`: compute `declaredValueClass(targetType.logicalType)` in `resolveSeekColumns`, add the untyped arm to the key-space gate, and carry `seekKeyClass: StorageClass | undefined` on `SeekColumns` (`'every'` and `undefined` both collapse to `undefined` — the runtime filters nothing).
- Rewrite the gate's block comment: it currently asserts that any non-sharing pair "could be encoded into seek keys that miss rows `=` considers equal". State instead what the research established — the pairs reaching this gate are the ones `=` does not convert, so the seek IS the comparison; the untyped arm's own hazard is the index comparator's non-totality across classes, which the runtime drop removes. Keep the existing NaN NOTE and the no-coercion NOTE verbatim.
- Add `seekKeyClass?: StorageClass` to `KeySetPushdown` (`planner/nodes/key-set-semi-join-node.ts`) with a docstring saying what it is for and that `undefined` means "filter nothing"; fill it in `planPushdown`.
- Update the "The rule declines … on all of" list in the rule's file header to describe the new arm.

## Phase 3 — the runtime filter

- In `emitKeySetSemiJoin`'s `run()`: build `seekable` from `seekByProbe.values()` under the class filter, return early when it is empty (log the reason, mirroring the empty-probe return's log), and read `seekable.length` wherever `probe.size` fed the seek decision (`withinBreakEven`, `seekBeatsStoppingWalk`) and the stamped key list. Leave the probe set and the per-row probe untouched; extend the existing `log(…)` line to report both counts.

## Phase 4 — tests

Three additions, no more (each pins a distinct branch; see *Tests must pay for themselves*):

- `test/optimizer/key-set-seek.spec.ts`: one new describe, sibling to `cross-type numeric seek keys` — an uncast `select value from json_each('[…]')` key list against the `INTEGER` target now produces exactly one `KeySetSemiJoin`, no hash semi join survives, and the rows are the same ones the hash semi join gave. Use the file's existing `keySetNodes` / `drain` idioms.
- `test/logic/08.4-key-set-semi-join.sqllogic`: a short new section with the row-level answers that must hold on both backends — the plain numeric list seeks and returns its rows; `'[1,"abc",2]'` returns the rows for 1 and 2 (the dedup hazard); `'["abc"]'` returns nothing; `'[true]'` returns the row whose key is 1.
- Nothing for the decline arms: an untyped pair against a semantic-ordering or normalizing type cannot be constructed as an equi-pair (see *Edge cases*), so a test for it would pin an unreachable branch.

## Phase 5 — docs

- `docs/types.md` § "The numeric seek key space": add the untyped-key paragraph — what `declaredValueClass` answers, why pass-through is the conversion `=` applies for such a pair, and the per-key drop with the comparator-non-totality reason. Keep the existing two "consequences worth stating" bullets; the no-coercion one is now load-bearing for two gates rather than one.
- `docs/optimizer-rules.md`, the `ruleKeySetSeek` entry (l.40): the key-space clause gains the untyped arm and the runtime drop.
- `docs/optimizer.md` l.119: the parenthetical "target/key types that do not share one seek key space" in the decline list, and the "The key-space gate admits any pair drawn from…" sentence, both need the untyped arm.
- `docs/optimizer-joins.md` l.166 describes `index-nested-loop`'s gate, which this ticket does not change — leave it, and do not let the two descriptions drift into implying the same rule.

## Phase 6 — validate

- `yarn workspace @quereus/quereus run lint` (eslint + the test-file type pass).
- `yarn test` from the repo root.
- `yarn test:store` — the sqllogic additions are the only reason the store leg matters here, and they are the point of putting them in sqllogic.
