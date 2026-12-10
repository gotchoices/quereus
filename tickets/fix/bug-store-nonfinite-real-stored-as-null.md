description: A table kept in persistent storage silently turns an infinite or not-a-number value into "no value" when it saves a row, so the number a query wrote comes back empty — and in a column declared to always have a value, the row ends up contradicting its own declaration.
architecture: docs/types.md#real
files:
  - packages/quereus-store/src/common/serialization.ts        # replacer / reviver — the one defective site
  - packages/quereus-store/test/serialization.spec.ts          # "should handle special float values" (line ~154) and the two round-trip properties (~309)
  - docs/types.md                                              # REAL / Physical representation — the rule being broken
  - docs/bundle.md                                             # line 59 — bundle round-trip requires Object.is fidelity for NaN / ±Infinity
repro: verified
----

# A store-backed row loses every non-finite REAL

`serializeRow` / `serializeValue` (`packages/quereus-store/src/common/serialization.ts`) encode a row with `JSON.stringify` plus a `replacer` that marker-wraps the two JS shapes JSON cannot carry: a `bigint` becomes `{"$bigint":"…"}` and a `Uint8Array` becomes `{"$blob":"…"}`. **There is no arm for a non-finite `number`.** `JSON.stringify(Infinity)`, `(-Infinity)` and `(NaN)` all emit the literal `null`, so the value is gone before it reaches the key-value provider, and `deserializeRow` has nothing to recover it from.

This is not about NaN specifically and needs no parameter binding — `1e309` is a plain SQL literal for `+Infinity`.

## What the specification requires

- `docs/types.md` REAL: values are `number`, and comparison is "numeric ordering with NaN handling (NaN sorts smallest, NaN = NaN)". `REAL_TYPE.validate` is `typeof v === 'number'`, which admits NaN and both infinities — they are conforming REAL values, so a REAL column must store and return them.
- `docs/bundle.md` line 59: a `number` that is NaN or ±Infinity round-trips through a bundle as **the identical `number` (`Object.is`)**. A store-backed table cannot honour that today — the value is already NULL before an export reads it.
- A memory-backed table does honour it (see the contrast below), so this is a backend divergence, not a documented engine-wide limitation.

## Reproduction (verified 2026-12-09, HEAD + the NaN-comparator fix from `bug-bound-nan-parameter-reaches-comparisons-and-storage`)

Against an isolated store module over the LevelDB provider, default `store` module:

```sql
create table r (id integer primary key, v real null);
insert into r values (1, 1e309), (2, -1e309), (3, 1.5);
select id, typeof(v) as t, v is null as n from r order by id;
-- store:  id 1 → ('null', true)   id 2 → ('null', true)   id 3 → ('real', false)
-- memory: id 1 → ('real', false)  id 2 → ('real', false)  id 3 → ('real', false)
```

Two further observations from the same run:

- **A `not null` column ends up holding NULL.** `create table nn (id integer primary key, v real not null); insert into nn values (1, 1e309)` is **accepted**, and `select v from nn` returns JS `null`. `typeof(v)` says `'null'` while `v is null` says `false` — the planner folds `is null` to `false` against a column declared `not null`, so the folded answer and the stored row disagree. The row violates its own declaration.
- **Primary-key and index bytes are NOT affected.** `create table pk (val real primary key, tag text)` with `-1e309`, `1.5`, `1e309` orders correctly (`order by val` gives neginf, mid, posinf) because the key path uses `encodeNumeric`, which carries non-finites faithfully. Only the row *value* is lost, which is what makes the loss silent: the row is still addressable, it just answers NULL for the column.

## The test comment that currently blesses this is stale, not a decision

`packages/quereus-store/test/serialization.spec.ts` ~line 154, "should handle special float values":

```ts
// Note: JSON doesn't support Infinity/-Infinity (they become null)
// and -0 becomes 0. This is expected behavior.
```

That is an assumption recorded in a test comment, not an accepted tradeoff weighed at the code site, and it contradicts both documents quoted above. Treat it as part of the bug: the value list it round-trips (`[0, 1.5, -1.5, 3.14159]`) contains no non-finite value at all, so the test asserts nothing about the claim in its own comment.

The `-0 becomes 0` half of that comment **is** fine and should stay: `compareNumericTotal` ranks `-0` and `+0` equal and `encodeNumeric` normalizes them to one key, so collapsing them loses nothing observable. Only the non-finite half is a defect.

## What the fix has to satisfy

- A NaN, `+Infinity` or `-Infinity` written to a store-backed REAL / NUMERIC / ANY column reads back as the identical `number` (`Object.is`), under both a nullable and a `not null` column.
- The marker shape stays unambiguous against user data the same way `$bigint` / `$blob` do — the existing `escapeMarkerKeys` / `isCollidingKey` machinery is the pattern to extend, and the round-trip properties at `serialization.spec.ts` ~309 are where a new marker's collision safety gets pinned.
- Records written by an earlier version hold a bare `null` where a non-finite value used to be; that is already-lost data and nothing can distinguish it from an intentional NULL. Say explicitly in the implement ticket whether reading such a record stays NULL (expected) rather than leaving it implied.
- The generalized coverage this class needs is rung 2 of the ladder: the two existing round-trip properties (`deserializeRow(serializeRow(row))`, `deserializeValue(serializeValue(value))`) draw from `generateValue`, whose `real` arm produces only finite values. Widening that arm to include NaN and both infinities — with an `Object.is` comparison, since `===` is false for NaN — is what keeps the whole class caught, and it is one edit rather than a new test file.

## Scope note

`serializeStats` / `deserializeStats` share the same `replacer` / `reviver` pair and persist column-statistics `minValue` / `maxValue`, so a non-finite column bound is lost the same way. That is the same site and the same fix; confirm it rather than filing it separately. A wrong statistic is a costing error, not a wrong answer, so it does not raise the severity.
