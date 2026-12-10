description: When two rows in one transaction have infinite or not-a-number values as their identifying key, the database treats them as the same row — so a check that should have rejected one of them at commit time is silently skipped, and bad data lands in the table.
architecture: docs/types.md#the-numeric-seek-key-space
files:
  - packages/quereus/src/util/key-tuple-codec.ts               # encodeElement line 68 / decodeElement line 86 — the one defective site, and the stale NOTE at line 64
  - packages/quereus/src/core/database-transaction.ts           # line 696 serializeKeyTuple (change-log key), line 941 decodeKeyTuple (getChangedKeyTuples)
  - packages/quereus/src/runtime/deferred-constraint-queue.ts   # line 50 rowIdentityAt → DeferredRowIdentity.primaryKey; latestPerRow / checksStillDue consume it
  - packages/quereus/src/runtime/delta-executor.ts              # line 329 tupleKey — the sibling keyer that already splits non-finites, and that this codec's header says it must agree with
  - packages/quereus/test/incremental/txn-bigint-key.spec.ts    # the existing codec test file — home for the generalized round-trip / injectivity guard
repro: verified
----

# Three distinct primary-key values share one change-log key

`encodeKeyTuple` (`packages/quereus/src/util/key-tuple-codec.ts`) is the reversible, type-faithful codec that keys the transaction change log and the deferred-constraint queue by a row's primary-key tuple. Its own header states the contract: *"The tag makes the encoding collision-free across types and the whole string reversible."*

The `number` arm breaks both halves:

```ts
case 'number': return 'n' + JSON.stringify(value);   // line 68
...
case 'n': return JSON.parse(rest) as number;         // line 86
```

`JSON.stringify` emits the literal `null` for every non-finite `number`, so `NaN`, `+Infinity` and `-Infinity` all encode to the element string `nnull` — one key for three distinct values — and decode back as JS `null` rather than the number that was written.

A primary key holding one of those values is not exotic. `1e309` is a plain SQL literal for `+Infinity`, and `sum()` over `+Infinity` and `-Infinity` mints a NaN from pure SQL with no parameter binding (`docs/functions.md`); `REAL_TYPE.validate` admits all three, and after `bug-bound-nan-parameter-reaches-comparisons-and-storage` the engine orders them as distinct values everywhere else — index bytes, primary-key comparators, `DISTINCT`, `GROUP BY`, the hash/set membership key. The change-log codec is now the only layer that folds them together.

## What goes wrong

**A deferred constraint violation is silently skipped.** This is the user-visible defect. The deferred-constraint queue identifies a row by `encodeKeyTuple` of its primary key (`rowIdentityAt`, `deferred-constraint-queue.ts` line 50). At commit, `checksStillDue` evaluates only `latestPerRow` for each identity — an earlier entry for *the same row* judged values that row no longer holds, so it is correctly dropped. With two different rows sharing one identity string, the earlier row's check is dropped as though it were a superseded version of the later one, and is never evaluated.

**A changed-row report is wrong.** `getChangedRowCounts` counts change-log entries per table, so two such rows count as one. `getChangedKeyTuples` decodes the key back to a tuple and yields `[null]` for a primary key that is not NULL.

**It disagrees with the keyer it is required to agree with.** `delta-executor`'s `tupleKey` (line 329) interpolates a number as `n:${v}`, so it keys `NaN`, `Infinity` and `-Infinity` apart. The codec's header NOTE says the two must stay consistent ("unify numerics in BOTH this codec and `delta-executor` `tupleKey` together"); on non-finites they already differ.

## The NOTE at the site is a stale assumption, not an accepted tradeoff

```ts
// NOTE: JSON.stringify(NaN|±Infinity) → "null" and -0 → "0", so those
// degenerate number PKs decode lossily (NaN→null, -0→0). Matches the prior
// canonical-JSON keying (no regression); a NaN/±Inf PK is nonsensical and
// unreachable via real DML. Fix here + in decodeElement together if it ever matters.
```

The premise in the last sentence is false, and was false when written — `1e309` needs no parameter binding. The note records no weighing of cost against benefit, so it does not bar re-filing. The `-0 → 0` half **is** correct and should stay: `compareNumericTotal` ranks `-0` and `+0` equal and every other identity layer collapses them to one key, so folding them loses nothing observable. Only the non-finite half is a defect.

## Reproduction (verified 2026-12-09, HEAD `ticket(implement): bug-bound-nan-parameter-reaches-comparisons-and-storage`)

```sql
create table parent (pid integer primary key) using memory;
insert into parent values (1);
create table child (
  val real primary key,
  ref integer null references parent(pid) deferrable initially deferred
) using memory;

begin;
-- primary key NaN, ref 99 — there is no parent 99, so this row violates the FK
insert into child select sum(v), 99 from (select 1e309 as v union all select -1e309);
-- primary key +Infinity, ref 1 — satisfied
insert into child values (1e309, 1);
commit;
```

- Observed: **`commit` succeeds.** `child` is left holding `(NaN, 99)` with no matching parent row.
- Expected: `commit` fails with the same `CHECK constraint failed: _fk_child_ref` that the identical single-row transaction with a finite primary key (`insert into child values (2.5, 99)`) raises — verified as the control in the same run.
- The order matters only in that the dropped check is the earlier-queued one; swapping the two inserts drops the other row's check instead.

## What the fix has to satisfy

- `encodeKeyTuple` is injective over `SqlValue` tuples again: `NaN`, `+Infinity` and `-Infinity` each get their own element string, distinct from each other, from every finite number, from NULL (`'0'`), and from the string values a `s`-tagged element could produce. `-0` continues to fold onto `0`.
- `decodeKeyTuple(encodeKeyTuple(t))` returns `t` for those values — `Object.is`, since `===` is false for NaN — so `getChangedKeyTuples` reports the primary key that was written.
- `encodeElement` and `decodeElement` change together (the existing note is right about that much), and the result stays consistent with `delta-executor`'s `tupleKey`, which already splits non-finites. Say in the implement ticket whether `tupleKey` needs a matching edit or is already correct.
- **The generalized guard is rung 2 of the ladder, and is the part that keeps this class caught.** One property over the codec — encode/decode round-trips every `SqlValue` (`Object.is` on numbers), and two values the engine considers distinct never encode to the same string — catches this instance, the `-0` arm, the bigint arm the file already worries about, and any future element tag. `packages/quereus/test/incremental/txn-bigint-key.spec.ts` is the existing home. A SQL-level regression for the dropped deferred check is worth having too, since that is the symptom a user would report; the reproduction above is the shape.

## Relationship to the other non-finite ticket

`fix/bug-store-nonfinite-real-stored-as-null` is the same **class** — a `JSON.stringify`-based serializer silently mapping a non-finite number onto `null` — at a different site (`packages/quereus-store/src/common/serialization.ts`, the store's row *values*) with a different fix (a marker shape beside `$bigint` / `$blob`). Neither blocks the other: that one loses a column's value on a store-backed table, this one loses a row's identity in the change log on any module, memory included. They are worth landing close together so the shared lesson lands once in `docs/types.md` — the identity-layer list at *The numeric seek key space* enumerates three layers and omits the change-log codec entirely, which is part of why this drifted.
