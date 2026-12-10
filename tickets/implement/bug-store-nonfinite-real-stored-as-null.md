description: A table kept in persistent storage silently turns an infinite or not-a-number value into "no value" when it saves a row, so the number a query wrote comes back empty — and in a column declared to always have a value, the row ends up contradicting its own declaration.
architecture: docs/types.md#numeric-types
files:
  - packages/quereus-store/src/common/serialization.ts        # the one defective site: add a `$real` marker (replacer arm, reviver arm, both key patterns) and update the two comments that list the markers
  - packages/quereus-store/test/serialization.spec.ts          # widen the random value generator, correct "should handle special float values", add three non-finite shapes to the statistics round-trip list
  - packages/quereus-store/test/column-coercion.spec.ts        # one store-backed SQL case in the "REAL affinity" block (~line 90)
  - docs/types.md                                              # REAL section (~line 370): one bullet of at most 40 words; the file is 107 words under the 12,000-word cap `yarn docs:check` enforces and a sibling ticket also adds to it
  - docs/store.md                                              # "Row Serialization" (~line 387): list the marker, say what an earlier-version record reads as
difficulty: easy
repro: verified
----

# A store-backed row loses every non-finite REAL

## What is wrong

A table that uses the store module (`create table … using store`, persistent key-value storage) writes each row with `serializeRow` / `serializeValue` in `packages/quereus-store/src/common/serialization.ts`. That codec calls `JSON.stringify` with a `replacer` function that rewrites the two JavaScript values JSON cannot carry: a `bigint` becomes `{"$bigint":"…"}` and a `Uint8Array` becomes `{"$blob":"…"}`. It has no case for `NaN`, `+Infinity` or `-Infinity`. `JSON.stringify` writes all three as the literal `null`, so the value is lost before it reaches the key-value store, and `deserializeRow` has nothing to recover it from.

No parameter binding is needed to reach this: `1e309` is a plain SQL literal for `+Infinity`. These are valid REAL values: `docs/types.md` says a REAL is a JavaScript `number` ("numeric ordering with NaN handling (NaN sorts smallest, NaN = NaN)"), and the type's validator accepts all three. A memory-backed table keeps them, so this is a difference between backends.

Reproduction (observed 2026-12-10 against current source, store module over the in-memory key-value provider `createInMemoryProvider` from `packages/quereus-store/src/testing`):

```sql
create table r (id integer primary key, v real null) using store;
insert into r values (1, 1e309), (2, -1e309), (3, 1.5);
select id, typeof(v) as t, v is null as n from r order by id;
-- store:  (1,'null',true)  (2,'null',true)  (3,'real',false)
-- memory: (1,'real',false) (2,'real',false) (3,'real',false)
```

At the codec layer: `deserializeValue(serializeValue(x))` and the same value inside `deserializeRow(serializeRow([1, x, 'a']))` return `null` for `NaN`, `Infinity` and `-Infinity`; the stored text is `null` and `[1,null,"a"]`.

Observed consequences beyond the table above, all from the same run:

- A `not null` column ends up holding NULL. `create table nn (id integer primary key, v real not null) using store; insert into nn values (1, 1e309)` is accepted, and `select v, typeof(v), v is null from nn` returns `(null, 'null', false)`. The planner folds `v is null` to `false` for a `not null` column while the stored row says otherwise.
- The primary-key column itself reads back empty. `create table pk (val real primary key, tag text) using store` with keys `-1e309`, `1.5`, `1e309`: `select val, tag from pk order by val` returns rows in the right order (the key bytes carry non-finite values correctly) but `val` is `null` for the two infinite rows.
- An equality lookup on a non-finite value finds nothing. With `create index n_c on n(c)` and a row holding `1e309` in `c`, `select id from n where c = 1e309` returns no rows, because the row's `c` reads as `null`.
- `any`, `numeric` and `real` columns all lose the value alike. A `json` column loses a non-finite number nested inside a document: `insert into js values (1, '{"a":1e400,"b":[-1e400]}')` reads back `{"a":null,"b":[null]}` on a store table and `{"a":Infinity,"b":[-Infinity]}` on a memory table (`1e400` parses to `Infinity`).
- `analyze` computes wrong column statistics for the same reason: after the inserts above it reports `nullCount` 2 and `minValue` = `maxValue` = 1.5.

The comment in `packages/quereus-store/test/serialization.spec.ts` ("should handle special float values") that says Infinity becoming `null` "is expected behavior" is an assumption, not a decision; its value list `[0, 1.5, -1.5, 3.14159]` contains no non-finite value, so the test asserts nothing about the claim. Its `-0 becomes 0` half is correct and stays: the engine ranks `-0` and `+0` equal and keys them as one value, so storing `-0` as `0` loses nothing observable.

## Root cause

One site: `replacer` in `packages/quereus-store/src/common/serialization.ts` (line ~156) has no arm for a non-finite `number`. `serializeStats` shares the same `replacer` / `reviver`, so the same change covers the persisted column statistics (`minValue`, `maxValue`, histogram `upperBound`); today a non-finite statistic is stored as `null` (observed: `deserializeStats(serializeStats(…))` of min `-Infinity`, max `Infinity`, bounds `NaN` and `Infinity` returns `null` for all four).

## The fix

A third marker beside `$bigint` and `$blob`. A `number` that is not finite is written as a one-key object whose value is its text: `{"$real":"NaN"}`, `{"$real":"Infinity"}` or `{"$real":"-Infinity"}`. Finite numbers are unchanged (`-0` is still written as `0`).

- `replacer`: one new arm, `typeof value === 'number' && !Number.isFinite(value)`, placed before the plain-object arm.
- `reviver`: a one-key object whose key is `$real` and whose value is exactly one of the three strings revives to that number. Any other `$real` payload is not a marker and falls through to the ordinary key-unescape path like any object. Look the text up by own key (`Object.hasOwn`) or with a `switch`, not with a bare `table[text]`, so a payload such as `"toString"` or `"__proto__"` cannot match an inherited property.
- `COLLIDING_KEY` and `ESCAPED_KEY` gain `real`, so a user JSON object with a `$real` key is escaped on write (`$real` to `$$real`) and unescaped on read, exactly as `$bigint`, `$blob` and `$json` keys are. This is what keeps a user value `{"$real":"NaN"}` from reading back as a number.
- `needsReviver` needs no change. Every marker is a one-key object, and `JSON.stringify` writes it with the literal `{"$` prefix, which is what the gate looks for. Verified for a top-level `serializeValue(NaN)` (the whole text is `{"$real":"NaN"}`), for a value inside a row (`[1,{"$real":"NaN"},"a"]`), and for a value nested in a user object (`{"a":[1,{"$real":"NaN"}]}`). Update the doc comment that says "a future fourth marker" and the module header comment that lists the markers.

Intended shape, applied to a scratch copy of the file and exercised (not applied to the repository):

```diff
 const BLOB_MARKER = '$blob';
+const REAL_MARKER = '$real';
+
+/** The three non-finite `number`s, by the text their `$real` marker carries. */
+const NON_FINITE_BY_TEXT: Readonly<Record<string, number>> = {
+  NaN: NaN,
+  Infinity: Infinity,
+  '-Infinity': -Infinity,
+};
 ...
-const COLLIDING_KEY = /^\$+(?:bigint|blob|json)$/;
+const COLLIDING_KEY = /^\$+(?:bigint|blob|real|json)$/;
-const ESCAPED_KEY = /^\$\$+(?:bigint|blob|json)$/;
+const ESCAPED_KEY = /^\$\$+(?:bigint|blob|real|json)$/;
 ...  (replacer, after the Uint8Array arm)
+  // JSON has no spelling for these three and `JSON.stringify` would emit `null`.
+  if (typeof value === 'number' && !Number.isFinite(value)) {
+    return { [REAL_MARKER]: String(value) };
+  }
 ...  (reviver, after the $blob arm)
+      // Any other `$real` payload is not a marker: it falls through to the unescape below.
+      if (key === REAL_MARKER && typeof obj[REAL_MARKER] === 'string'
+        && Object.hasOwn(NON_FINITE_BY_TEXT, obj[REAL_MARKER])) {
+        return NON_FINITE_BY_TEXT[obj[REAL_MARKER]];
+      }
```

## Edge cases & interactions

- **Marker versus user JSON keys.** A user object `{"$real":"NaN"}`, `{"$real":5}`, `{"$$real":"x"}`, `{"$real":"NaN","other":1}`, `{"other":1,"$real":"NaN"}`, `{"$real":"nan"}`, `{"$real":null}` and `{"$real":"toString"}` all round-trip unchanged as objects, at the top level, in a row, and nested (checked in a scratch spec against the intended shape). Verified in the repository by the widened round-trip properties below (the single-key look-alike `{ $real: 'Infinity' }` sits in the `jsonArray` arm; with `real` removed from the two key patterns those properties fail).
- **Non-finite values nested in a JSON value.** A `json` column holding `1e400` inside a document now keeps `Infinity`, matching a memory table. By the same codec change; no extra test.
- **Statistics.** `serializeStats` / `deserializeStats` use the same pair. Verified by adding `NaN`, `Infinity` and `-Infinity` to the shape list of the existing test "round-trips min/max and histogram bounds for every SqlValue shape" (it checks `minValue`, `maxValue` and a histogram `upperBound`).
- **Records written by an earlier version.** They hold a bare `null` where a non-finite value was. That data is already lost and nothing distinguishes it from an intentional NULL, so it reads back as NULL and stays NULL. State this in `docs/store.md`; no migration, no stored-format version (the store has none; the NOTE in `deserializeRow` records that adding one was weighed and declined).
- **Earlier-version rows whose user JSON has a `$real` or `$$real` key.** Before this change those keys were not escaped. Checked by running the new reader over hand-written old-format records: a record holding the single-key object `{"$real":"NaN"}` (or `"Infinity"`, `"-Infinity"`) now reads back as that number instead of the object; a key `$$real` (or `$$$real`) reads back with one `$` removed; `{"$real":5}`, `{"$real":"abc"}` and any `$real` object with a second key are unaffected. This is the same exposure the earlier change that introduced key escaping created for `$bigint` / `$blob` / `$json` keys; that change recorded it with a code comment on the legacy `$json` read arm and one paragraph in `docs/store.md`, with no migration. Record this one with a `NOTE:` above `COLLIDING_KEY` and the sentence in `docs/store.md` — "NOTE: rows written before `$real` joined these patterns that hold user JSON with a `$real` key (a single-key object whose value is `NaN`, `Infinity` or `-Infinity`) read back as that number, and a `$$real` key reads back as `$real`; telling the two apart needs a stored-format version, which the store lacks; if one is ever added, key the escaping on it." Verified by inspection of the comment; the behaviour was checked once in a scratch run.
- **`-0`.** Stays `0` on write (not a marker case). Verified by the corrected "should handle special float values" test (`Object.is(deserialized[7], 0)`).
- **The reviver gate.** Verified by the widened properties (a marker lost to the gate would round-trip as an object, failing the property) and by the codec check above that every marker text contains `{"$`. The existing negative self-test is unchanged.
- **Primary-key and index bytes.** Not affected and not touched: they use `encodeNumeric`, which already carries non-finite values. They are listed only because the symptom list above shows the row value, not the key bytes, was wrong.
- **Hot path.** The new arm adds one `typeof` and one `Number.isFinite` per numeric cell on write; reads are unchanged for rows with no marker. No benchmark was run; by reading, the cost is a few machine instructions per numeric cell.
- **Other serializers with the same defect are out of scope.** Do not fold them in here: the sync value encoding and the materialized-view group key have their own backlog tickets (`bug-sync-nonfinite-real-replicates-as-null`, `bug-materialized-view-merges-nonfinite-and-null-groups`), and the change-log key codec is ticket `bug-nonfinite-real-primary-keys-collide-in-change-log`.

## Tests

Existing store tests only; no new test file. Run with `yarn workspace @quereus/store run test` (Mocha through `packages/quereus-store/register.mjs`, specs under `packages/quereus-store/test/**/*.spec.ts`); one file: `yarn workspace @quereus/store run test:single packages/quereus-store/test/serialization.spec.ts`. Type-check including test files: `yarn workspace @quereus/store run typecheck`.

In `packages/quereus-store/test/serialization.spec.ts`:

- Widen the `'number'` arm of `generateValue` (named `number`, not `real`, in the file) so one draw in four is `NaN`, `Infinity` or `-Infinity`. Rewrite the finite branch as `Math.round((rand() - 0.5) * 20000) / 10 + 0`: the `+ 0` turns a rounded `-0` into `0`, which the widened stream would otherwise be able to draw and the codec stores as `0`. Keep the existing `expect(result).to.deep.equal(row)` comparisons: chai's deep-equal treats `NaN` as equal to `NaN` and distinguishes `+0` from `-0`, which is the `Object.is` behaviour wanted, so no comparison helper is needed (checked by running the two properties against the intended shape).
- In the same generator add `$real` look-alikes to existing arms so the escaping is pinned: `jsonMarkerCollision` gains `$real: 'NaN'`, `jsonEscapedLookalike` gains `$$real: 'x'`, and `jsonArray` gains a trailing `{ $real: 'Infinity' }` element (the single-key object that would be read as a marker if `real` were missing from the key patterns).
- Correct "should handle special float values": replace the stale comment with one saying non-finite values travel as `$real` markers and `-0` is stored as `0` by design, and use the row `[0, 1.5, -1.5, 3.14159, NaN, Infinity, -Infinity, -0]`. Expected: the first four cells deep-equal `[0, 1.5, -1.5, 3.14159]`, cell 4 is `NaN`, cell 5 is `Infinity`, cell 6 is `-Infinity`, and `Object.is(cell 7, 0)` is true.
- Add `{ label: 'NaN', value: NaN }`, `{ label: 'positive infinity', value: Infinity }`, `{ label: 'negative infinity', value: -Infinity }` after the `real` entry of the statistics shape list. Expected: the whole record deep-equals (this is the check that statistics keep a non-finite bound).

Run against the unmodified codec this edited spec fails four tests (the corrected special-float test, the statistics shape test, and both round-trip properties); against the intended shape it passes 31 of 31; against the intended shape with `real` removed from the two key patterns the two round-trip properties fail. These counts come from a scratch copy of the spec; confirm them once on the real files.

In `packages/quereus-store/test/column-coercion.spec.ts`, in the `REAL affinity` block after the existing `'2.71'` case, one store-backed SQL case (that file already builds a `Database` with a `StoreModule` over an in-memory provider and uses `USING store`):

```ts
it('keeps a non-finite value in a not null column', async () => {
	await db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, r REAL NOT NULL) USING store`);
	await db.exec(`INSERT INTO t VALUES (1, 1e309)`);
	const row = await db.get(`SELECT r, typeof(r) as tr FROM t WHERE id = 1`);
	expect(row?.r).to.equal(Infinity);
	expect(row?.tr).to.equal('real');
});
```

Expected before the fix: `r` is `null` and `tr` is `'null'`. Expected after: `Infinity` and `'real'`. It is the end-to-end form of the reproduction; keep it to this one case.

## Docs

- `docs/types.md`, REAL section (the `**REAL**` bullets, ~line 370): add one bullet of at most 40 words. `yarn docs:check` fails the file past 12,000 words; it is at 11,893 (`wc -w docs/types.md`), and ticket `bug-nonfinite-real-primary-keys-collide-in-change-log` adds one sentence of up to 40 words to the same file. The bullet: a store-backed table keeps NaN and ±Infinity as `{"$real":"NaN"|"Infinity"|"-Infinity"}` markers inside its row JSON, linking to `store.md#row-serialization`.
- `docs/store.md`, `### Row Serialization` (~line 387): add `number` values that are NaN or ±Infinity via `{"$real": "NaN" | "Infinity" | "-Infinity"}` to the bullet list; add `real` to the sentence on marker-colliding keys; add one sentence that a record written before this change holds `null` where a non-finite value was and reads back as NULL.
- `docs/bundle.md` needs no change: its line 59 states that a non-finite `number` round-trips through a bundle as the identical `number`. The bundle codec (`packages/quereus-bundle/src/value-codec.ts`) writes `.nan` / `.inf` / `-.inf` and already honours that; the claim was only unreachable for a store-backed source table, which this fix repairs.

## TODO

- Add the `$real` marker to `packages/quereus-store/src/common/serialization.ts` as described under The fix; update the module header comment and the `needsReviver` doc comment ("a future fourth marker").
- Add the `NOTE:` above `COLLIDING_KEY` about earlier-version rows with a `$real` / `$$real` user key.
- Edit `packages/quereus-store/test/serialization.spec.ts` as listed under Tests.
- Add the one store-backed case to `packages/quereus-store/test/column-coercion.spec.ts`.
- Update `docs/types.md` and `docs/store.md` as listed under Docs.
- Run `yarn workspace @quereus/store run test`, `yarn workspace @quereus/store run typecheck` and `yarn docs:check`.
