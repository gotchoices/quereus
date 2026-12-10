description: When two rows in one transaction have infinite or not-a-number values as their identifying key, the database treats them as the same row, so a check that should have rejected one of them at commit time is silently skipped and the bad row stays in the table.
architecture: docs/types.md#the-numeric-seek-key-space
files:
  - packages/quereus/src/util/key-tuple-codec.ts  # encodeElement (number arm, line 68) and decodeElement (n arm, line 86): spell the three non-finite numbers out; replace the stale NOTE at line 64
  - packages/quereus/test/incremental/txn-bigint-key.spec.ts  # replace the one-tuple round-trip test with a property over a value table (round trip, and equal encoding only for values the engine treats as equal)
  - packages/quereus/test/logic/41.17-deferred-check-on-superseded-row.sqllogic  # new section: the deferred foreign-key check on a NaN primary-key row is not skipped
  - docs/runtime.md  # the `rowIdentity` paragraph (~line 968): what the change-log key codec guarantees
  - docs/types.md  # "The numeric seek key space": one sentence (the file is 107 words under the doc size cap)
difficulty: easy
repro: verified
----

# Three distinct primary-key values share one change-log key

## What is wrong

The transaction change log and the deferred-constraint queue (the list of constraint checks postponed to commit) identify a row by `encodeKeyTuple`, in `packages/quereus/src/util/key-tuple-codec.ts`. The function turns a row's primary-key values into a string, and `decodeKeyTuple` turns the string back into the values. The file header promises that the encoding is collision-free across types and reversible.

For a `number`, `encodeElement` writes `'n' + JSON.stringify(value)`. `JSON.stringify` writes `null` for `NaN`, `+Infinity` and `-Infinity`, so all three become the element string `nnull`, and `decodeElement` returns JS `null` for it. Observed on current source:

```
encodeKeyTuple([NaN])       -> ["nnull"]   decodes to [null]
encodeKeyTuple([Infinity])  -> ["nnull"]   decodes to [null]
encodeKeyTuple([-Infinity]) -> ["nnull"]   decodes to [null]
```

These values can be primary keys without any parameter binding: `1e309` is a SQL literal for `+Infinity`, and `sum()` over `1e309` and `-1e309` produces `NaN`. Every other place that identifies values already treats the three as distinct (index bytes, primary-key comparison, `distinct`, `group by`, the hash/set key); this codec is the only one that merges them.

Three effects, all observed on current source with the `memory` module:

- **A deferred constraint check is silently skipped** (the user-visible defect). At commit the queue keeps only the latest queued check for each row identity and drops earlier ones as superseded versions of the same row. Two different rows with one identity string make the earlier row's check look superseded, so it never runs.
- **`getChangedRowCounts` and `getChangedKeyTuples` (`core/database-transaction.ts`) are wrong.** Two rows were counted as one (`Map { 'main.child' => 1 }`), and `getChangedKeyTuples('main.child')` returned `[ [ null ] ]` for a primary key that is not null.
- **`getChangedTuples` loses tuples.** It uses the same encoding only to drop duplicate captured-column tuples (`database-transaction.ts` line 991). Tuples that differ only by which non-finite number they hold are reported once. This is the same defect reached through a different caller; by reading, not observed.

### Reproduction (observed on current source)

```sql
create table parent (pid integer primary key) using memory;
insert into parent values (1);
create table child (
  val real primary key,
  ref integer null references parent(pid) deferrable initially deferred
) using memory;

begin;
-- primary key NaN, ref 99: there is no parent 99, so this row violates the foreign key
insert into child select sum(v), 99 from (select 1e309 as v union all select -1e309);
-- primary key +Infinity, ref 1: satisfied
insert into child values (1e309, 1);
commit;
```

Observed: `commit` succeeds and `child` holds `(NaN, 99)` and `(Infinity, 1)`. Expected: `commit` fails with `CHECK constraint failed: _fk_child_ref`, which is what the same transaction raises when the first row has a finite key (`insert into child values (2.5, 99)`; observed as a control). The order matters only in that the dropped check is the earlier queued one.

## Root cause

One site: the `number` arm of `encodeElement` and the `n` arm of `decodeElement` in `key-tuple-codec.ts`. The comment above the `number` arm (`NOTE: ... a NaN/±Inf PK is nonsensical and unreachable via real DML`) is false, since the reproduction above uses plain SQL. It records no weighing of cost against benefit, so it is not an accepted tradeoff. Its `-0` half is correct and stays.

## The fix

In `encodeElement`, the `number` arm:

- a finite number keeps today's spelling, `'n' + JSON.stringify(value)`. So `-0` still encodes as `n0` and folds onto `0`, deliberately: `compareNumericTotal` ranks `-0` and `0` equal and every other identity layer collapses them to one key.
- a non-finite number is spelled `'n' + String(value)`: exactly `nNaN`, `nInfinity`, `n-Infinity`.

In `decodeElement`, the `n` arm: the three strings `NaN`, `Infinity`, `-Infinity` (the part after the tag) map back to `NaN`, `Infinity`, `-Infinity`; anything else goes through `JSON.parse` as today. Do not replace this with a blanket `Number(rest)`: `Number('')` is `0`, which would turn a corrupt key into a valid one.

Replace the stale `NOTE:` at the site with a short comment saying that `-0` folds onto `0` on purpose because every other identity layer treats them as one value (`compareNumericTotal`), and that the non-finite values are spelled out because `JSON.stringify` writes all three as `null`.

`encodeElement` and `decodeElement` change together; no other code parses the element strings (searched `packages/*/src` for `nnull`, `'n' +`, `startsWith('n')`: only the codec itself matches).

### Consistency with `delta-executor`'s `tupleKey`

`tupleKey` (`runtime/delta-executor.ts` line 324) builds its key for a number with `` `n:${v}` ``. That yields `n:NaN`, `n:Infinity`, `n:-Infinity`, and `n:0` for `-0` (a template literal converts `-0` to `"0"`). It already keeps the three non-finites apart from each other and from every finite number, and folds `-0` onto `0`. The codec header requires the two keyers to agree on which values are keyed together and apart, not to produce identical strings. With the new spelling they agree on every number, including all three non-finites and `-0`. `tupleKey` needs no edit.

The two keyers are not compared with each other as strings. `intersectTuples` (`delta-executor.ts` line 578) applies `tupleKey` to the watch literals and to the tuples that `getChangedTuples` returns; those tuples are the original captured values, and the codec's encoding is used there only to drop duplicates.

### Compatibility

No encoded string is stored or sent anywhere. Every use is inside one process, in the per-transaction change log or the per-connection deferred-constraint queue, discarded at commit or rollback: `serializeKeyTuple` and `getChangedTuples` in `core/database-transaction.ts`, and `rowIdentityAt` in `runtime/deferred-constraint-queue.ts`. Changing the spelling therefore has no migration or cross-version consequence.

## Edge cases & interactions

- **`NaN`, `+Infinity`, `-Infinity` each distinct, from each other and from every finite number:** verified by the property test (equal encoding exactly when the oracle says the values are the same).
- **They decode to the number that was written** (`Object.is`, since `NaN === NaN` is false): verified by the property test round trip.
- **`-0`:** encodes like `0` and decodes as `0`. The property test lists `-0` and `0` as the one pair of numbers expected to share an encoding, and expects the decoded value `0` for `-0`.
- **Finite numbers with long spellings** (`1e21`, `5e-324`, `Number.MAX_SAFE_INTEGER`): unchanged, verified by the property test round trip.
- **Bigint beyond 2^53, negative bigint, `5n` versus `5`:** the codec keeps `5n` and `5` apart on purpose (codec header). Verified by the property test (the `5n`/`5` pair is expected distinct).
- **A string that looks like another tag** (`'nNaN'`, `'nnull'`, `'0'`, `'i5'`, `'b1'`): a string always encodes with the tag `s` as its first character, so it cannot equal an `n`, `0`, `i` or `b` element. Verified by the property test with those strings in the value table, and by reading `encodeElement`.
- **Empty string and empty blob:** in the value table of the property test.
- **JSON objects with reordered keys** share one encoding; arrays with reordered elements do not. Verified by the property test.
- **A non-finite number inside a JSON object or array is not covered** and is out of scope. `canonicalJsonString` uses `JSON.stringify`, so `{a: NaN}` and `{a: null}` encode alike (observed). It is not reachable from SQL: `json_array(sum(v))` over the NaN-producing query returns `[null]` and `json_object('a', sum(v))` returns `{"a":null}`, because the JSON functions already map NaN to null (observed). Only a bound parameter holding such an object could reach it. The property test must not put non-finite numbers inside JSON values.
- **Corrupt key text** such as `["n"]` or `["nfoo"]`: `decodeElement` still reaches `JSON.parse` and throws, as today. By reading; not tested.
- **The skipped deferred check (the user-visible symptom):** verified by the SQL regression below.
- **A table stored by the persistent store** loses non-finite real values on write regardless of this fix (ticket `bug-store-nonfinite-real-stored-as-null`), so the SQL regression uses `using memory`, as `test/logic/22-boundary-values.sqllogic` does for the same reason.

## Tests

Exactly two.

### 1. A property over the codec, in `packages/quereus/test/incremental/txn-bigint-key.spec.ts`

Replace the test "round-trips every SqlValue class, including blobs" and the test "keys bigint distinctly from number, and reorder-equal objects identically" (both in `describe('key-tuple-codec: type-faithful reversible round-trip')`) with one test over a hand-written table of values. `fast-check` is available in the package but not needed: the domain is a short list of boundary values and every ordered pair can be checked directly.

The value table:

- null
- strings `''`, `'a'`, `'0'`, `'nNaN'`, `'nnull'`, `'i5'`, `'b1'`, `'x00'`, `'j{}'`
- numbers `0`, `-0`, `1`, `-3.5`, `1e21`, `5e-324`, `Number.MAX_SAFE_INTEGER`, `NaN`, `Infinity`, `-Infinity`
- bigints `0n`, `5n`, `-5n`, `9007199254740993n`, `-9007199254740993n`
- booleans `true`, `false`
- blobs `new Uint8Array([])`, `new Uint8Array([0])`, `new Uint8Array([0, 1, 254, 255])`
- JSON values `{}`, `{ a: 1, b: 2 }`, `{ b: 2, a: 1 }`, `{ a: { c: 1, d: 2 }, b: [1, 'x', null] }`, `{ b: [1, 'x', null], a: { d: 2, c: 1 } }`, `[]`, `[1, 2]`, `[2, 1]`, `[1, 'x', null]`

Two assertions:

- **Round trip.** For each value `v`, `decodeKeyTuple(encodeKeyTuple([v]))` is a one-element tuple whose element equals `v`: for numbers `Object.is`, with `-0` expected back as `0`; for bigints and strings and booleans `===`; for blobs a `Uint8Array` with the same bytes; for JSON `deep.equal` (key order does not matter to it); `null` stays `null`. Expected: all pass.
- **Injectivity.** For every ordered pair `(a, b)` from the table, `encodeKeyTuple([a]) === encodeKeyTuple([b])` holds exactly when `sameValue(a, b)`, an oracle written in the test and independent of the codec: two numbers are the same when `Object.is` says so or both are zero (so `-0` and `0` are the same, `NaN` equals only `NaN`); two bigints, two strings or two booleans when `===`; two blobs when length and bytes match; two JSON values when `deep.equal` (so reordered object keys are the same, `[1, 2]` and `[2, 1]` are not); two `null`s; values of different kinds are never the same (`5` and `5n`, `5` and `'5'`, `NaN` and `null`, `true` and `1`). Expected: the only pairs that share an encoding are `-0`/`0` and the reordered-key JSON objects; today `NaN`, `Infinity` and `-Infinity` also share one, and the `NaN` round trip returns `null`, so the test fails before the fix.

### 2. An SQL regression, in `packages/quereus/test/logic/41.17-deferred-check-on-superseded-row.sqllogic`

Append a section to that file (it covers which queued deferred checks are still due at commit; it already enables `pragma foreign_keys`). The reproduction above, with this file's table naming:

```
create table sr_np (pid integer primary key);
insert into sr_np values (1);
create table sr_nan (val real primary key,
	ref integer null references sr_np(pid) deferrable initially deferred) using memory;

begin;
insert into sr_nan select sum(v), 99 from (select 1e309 as v union all select -1e309);
insert into sr_nan values (1e309, 1);
-- run

commit;
-- error: constraint

select count(*) as cnt from sr_nan;
→ [{"cnt":0}]
```

Expected after the fix: the commit fails with the foreign-key `CHECK constraint failed` error and the table is empty after the failed commit (a failed commit rolls the transaction back, as in the neighbouring sections of the file). The rows assert only the count, because expected rows are parsed as JSON, which has no `NaN`. Run through `Database.exec` on current source, `commit` succeeds and the count is 2 (the defect). The sqllogic section itself and the post-fix result have not been run; if the failed commit leaves a different count, find out why before changing the expectation.

## Docs

`docs/types.md` is 107 words under the 12,000-word cap `yarn docs:check` enforces (11,893 words, `wc -w docs/types.md`), and ticket `bug-store-nonfinite-real-stored-as-null` adds a bullet to the same file. So the explanation goes in `docs/runtime.md` (10,743 words) and `docs/types.md` gets one sentence of at most 40 words.

- `docs/runtime.md`, the paragraph beginning "`rowIdentity` names the row the check is about in the terms the transaction change log keys writes by" (~line 968). Add after it:

  > `encodeKeyTuple` (`src/util/key-tuple-codec.ts`) is reversible and keeps every value the engine treats as distinct under its own key. It is not part of the numeric seek key space (docs/types.md): it keeps `5` and `5n` apart on purpose, because a table's primary-key storage type is stable per row. On non-finite numbers and signed zero it agrees with the other identity layers: `NaN`, `+Infinity` and `-Infinity` each have their own encoding (`JSON.stringify` would write all three as `null`), and `-0` folds onto `0`. `delta-executor`'s `tupleKey` partitions numbers the same way. The property test in `test/incremental/txn-bigint-key.spec.ts` checks the round trip and that two different values never share a key.

- `docs/types.md`, "The numeric seek key space": that section lists three layers that implement numeric identity (hash/set membership key, in-memory BTrees, persistent store key bytes) and does not mention the change-log codec. Add one sentence after the list of two consequences (after the `BOOLEAN` bullet), so the "three layers" wording stays true: the change-log key codec is a fourth keyer outside this key space that must still keep `NaN`, `+Infinity` and `-Infinity` apart and fold `-0` onto `0`, with a link to the runtime.md paragraph. Run `yarn docs:check`.

## TODO

- Edit `encodeElement` and `decodeElement` in `packages/quereus/src/util/key-tuple-codec.ts` as specified; replace the stale `NOTE:` with the short comment.
- Replace the two codec tests in `packages/quereus/test/incremental/txn-bigint-key.spec.ts` with the property test.
- Append the `sr_nan` section to `packages/quereus/test/logic/41.17-deferred-check-on-superseded-row.sqllogic`.
- Add the paragraph to `docs/runtime.md` and the one sentence to `docs/types.md`; run `yarn docs:check`.
- Run `yarn workspace @quereus/quereus test`, `yarn workspace @quereus/quereus lint`.
