description: Two rows in one transaction whose identifying key was infinite or not-a-number used to look like the same row, so a constraint check that should have failed the commit was silently dropped; the key encoding now keeps those values apart.
architecture: docs/types.md#the-numeric-seek-key-space
files:
  - packages/quereus/src/util/key-tuple-codec.ts  # the fix: encodeElement number arm + new decodeNumber helper
  - packages/quereus/test/incremental/txn-bigint-key.spec.ts  # the two old codec tests replaced by one property test
  - packages/quereus/test/logic/41.17-deferred-check-on-superseded-row.sqllogic  # new sr_nan section at end of file
  - docs/runtime.md  # paragraph after the `rowIdentity` paragraph (~line 975)
  - docs/types.md  # one sentence at the end of "The numeric seek key space"
----

# Non-finite real primary keys no longer share one change-log key

## What changed

`encodeElement` in `packages/quereus/src/util/key-tuple-codec.ts` wrote `'n' + JSON.stringify(value)` for every number. `JSON.stringify` writes `null` for `NaN`, `+Infinity` and `-Infinity`, so all three encoded as `nnull` and decoded as JS `null`. The change log and the deferred-constraint queue key rows by this encoding, so two rows with different non-finite keys looked like two versions of one row, and the earlier row's deferred check was dropped as superseded.

Now a finite number keeps its old spelling and a non-finite number is spelled out: `nNaN`, `nInfinity`, `n-Infinity`. A new `decodeNumber` helper maps exactly those three bodies back and sends everything else through `JSON.parse` as before — deliberately not `Number(rest)`, which would turn a corrupt body (`Number('')` is `0`) into a valid key. `-0` still folds onto `0`, now with a comment saying that is on purpose because `compareNumericTotal` and every other identity layer treat them as one value. The stale `NOTE:` claiming a non-finite primary key was unreachable via DML is gone — it was false.

`delta-executor`'s `tupleKey` already partitioned numbers this way and was not touched.

## What to look at when reviewing

- **The fix is observed, both directions.** With the fix, the ticket's reproduction raises `CHECK constraint failed: _fk_sr_nan_ref` at commit and the table is empty afterwards (run through `Database.exec`; before the fix the commit succeeded and the table held both rows). The new property test was also run against a deliberately reverted `encodeElement` and failed there (`number NaN decoded as null`), so it genuinely covers the defect rather than passing either way.
- **`yarn workspace @quereus/quereus test`**: 11340 passing, 23 pending, no failures. **`yarn workspace @quereus/quereus lint`**: clean. **`yarn docs:check`**: passes (`docs/types.md` now 11927 words, 73 under the 12000-word cap — a reviewer adding to that file should split it first).
- **The property test's oracle.** `sameValue` in the spec is written independently of the codec and decides which pairs may share a key. Worth checking it is right rather than merely agreeing with the implementation: numbers are the same under `Object.is` or when both are zero; blobs by bytes; JSON by chai `deep.equal` (so reordered object keys are one value, `[1,2]` and `[2,1]` are not); different kinds are never the same (`5` vs `5n`, `5` vs `'5'`, `NaN` vs `null`, `true` vs `1`). The `json` arm uses a `try`/`catch` around `expect(...).to.deep.equal(...)` to get a boolean out of chai — serviceable, but it is the one place the oracle leans on a test library.
- **Test count.** Two codec tests were replaced by one; the net new tests are that one property test plus the one sqllogic section. The four `TransactionManager` tests above it in the same file were left alone.

## Known gaps

- **Non-finite numbers inside a JSON value are still merged and that is out of scope.** `canonicalJsonString` uses `JSON.stringify`, so `{a: NaN}` and `{a: null}` encode alike (observed). Not reachable from SQL — the JSON functions already map `NaN` to `null` (`json_object('a', sum(v))` over the NaN-producing query returns `{"a":null}`, observed) — so only a bound parameter holding such an object could reach it. The property test deliberately keeps non-finite numbers out of its JSON values; the comment on the value table says so.
- **Corrupt key text** (`["n"]`, `["nfoo"]`) still reaches `JSON.parse` and throws, as before. Read, not tested.
- **`getChangedTuples` losing tuples that differ only by which non-finite number they hold** (`core/database-transaction.ts` line 991) is fixed by the same encoding change, but was never observed directly — it was reasoned from the code and is not separately tested.
- **The sqllogic section uses `using memory`** because the persistent store cannot hold a non-finite real at all (ticket `bug-store-nonfinite-real-stored-as-null`). The section is therefore not exercised by `yarn test:store`'s store pass in a meaningful way.
- **No tripwires were parked.** Nothing conditional surfaced beyond the JSON-value gap above, which is recorded here and in the test's comment rather than as a `NOTE:`.
