description: A table kept in persistent storage used to silently turn an infinite or not-a-number value into "no value" when saving a row; it now stores all three and reads them back unchanged.
architecture: docs/types.md#numeric-types
files:
  - packages/quereus-store/src/common/serialization.ts        # the fix: `$real` marker (replacer arm, reviver arm, both key patterns), module header comment, NOTE above COLLIDING_KEY
  - packages/quereus-store/test/serialization.spec.ts          # widened generator, corrected "should handle special float values", three non-finite statistics shapes
  - packages/quereus-store/test/column-coercion.spec.ts        # one store-backed SQL case in the "REAL affinity" block
  - docs/types.md                                              # REAL section, one Storage bullet (line 382)
  - docs/store.md                                              # "Row Serialization": marker listed, escaping sentence, earlier-version paragraph
----

# What landed

A store-backed row used to lose `NaN`, `+Infinity` and `-Infinity`: the extended-JSON codec in `packages/quereus-store/src/common/serialization.ts` had replacer arms only for `bigint` and `Uint8Array`, so `JSON.stringify` wrote all three non-finite numbers as the literal `null`. The fix adds a third marker, `{"$real": "NaN" | "Infinity" | "-Infinity"}`, exactly as the implement ticket specified.

- `REAL_MARKER` and `NON_FINITE_BY_TEXT` (a frozen-shape lookup of the three texts) added beside the existing markers.
- `replacer`: one arm, `typeof value === 'number' && !Number.isFinite(value)`, placed after the `Uint8Array` arm and before the plain-object arm, so it is reached before key escaping.
- `reviver`: a single-key `$real` object whose value is a string present as an **own** key of `NON_FINITE_BY_TEXT` (`Object.hasOwn`, so a payload of `"toString"` or `"__proto__"` cannot match an inherited property) revives to that number. Any other `$real` payload falls through to the ordinary key-unescape path.
- `COLLIDING_KEY` / `ESCAPED_KEY` gained `real`, so a user JSON key `$real` is escaped to `$$real` on write and restored on read — this is what keeps a user value `{"$real":"NaN"}` from reading back as a number.
- `needsReviver` unchanged (every marker is a single-key object and so serializes with the literal `{"$` sigil the gate looks for). Its "a future fourth marker" wording and the module header's marker list were updated.
- `serializeStats` / `deserializeStats` share the same pair, so persisted column statistics (`minValue`, `maxValue`, histogram `upperBound`) keep non-finite bounds with no further change.

A `NOTE:` above `COLLIDING_KEY` records the accepted exposure: a row written before `$real` joined the key patterns that holds user JSON with a `$real` key now reads back as a number, and a `$$real` key reads back as `$real`. Telling the two apart needs a stored-format version the store does not have; this is the same exposure the earlier `$bigint`/`$blob`/`$json` key-escaping change created and recorded the same way.

`-0` still writes as `0` (not a marker case) — deliberate, and now stated in the test's comment rather than lumped in with the Infinity claim.

# Validation

- `yarn workspace @quereus/store run test` — **2029 passing, 0 failing**.
- `yarn workspace @quereus/store run test:single packages/quereus-store/test/serialization.spec.ts` — **31 passing**, matching the count the implement ticket predicted for the intended shape.
- `yarn workspace @quereus/store run typecheck` — exit 0.
- `yarn docs:check` — passes. `docs/types.md` is now 11,947 words, 53 under the 12,000-word cap; the ticket's sibling (`bug-nonfinite-real-primary-keys-collide-in-change-log`) still has room for its ≤40-word sentence, but only just. Note the file was already 11,927 when this ticket started, not the 11,893 the ticket recorded — the margin is tighter than planned.

## Tests added or changed, and what each verifies

- `serialization.spec.ts`, `generateValue` `'number'` arm widened — one draw in four is `NaN`, `Infinity` or `-Infinity`; the finite branch gained `+ 0` so a rounded `-0` normalizes to `0`, which is what the codec stores. This makes the two existing round-trip properties (300 rows and 300 values each) cover non-finite values at every nesting position the generator reaches. Chai's `deep.equal` treats `NaN` as equal to `NaN` and distinguishes `+0` from `-0`, so no comparison helper was needed.
- `serialization.spec.ts`, `$real` look-alikes added to three generator arms — `jsonMarkerCollision` gains `$real: 'NaN'`, `jsonEscapedLookalike` gains `$$real: 'x'`, `jsonArray` gains a trailing `{ $real: 'Infinity' }` element. Pins the key escaping: the single-key array element is the one that would be read as a marker if `real` were missing from the two key patterns.
- `serialization.spec.ts`, "should handle special float values" corrected — its old comment asserted Infinity-becomes-null was expected behaviour while its value list `[0, 1.5, -1.5, 3.14159]` contained no non-finite value, so it asserted nothing about the claim. Now `[0, 1.5, -1.5, 3.14159, NaN, Infinity, -Infinity, -0]`, checking each non-finite cell and `Object.is(cell 7, 0)`.
- `serialization.spec.ts`, three shapes (`NaN`, positive infinity, negative infinity) added to the statistics round-trip list — verifies a non-finite `minValue`, `maxValue` and histogram `upperBound` survives `serializeStats`/`deserializeStats`.
- `column-coercion.spec.ts`, "keeps a non-finite value in a not null column" — the end-to-end form of the reproduction: `insert into t values (1, 1e309)` into a `real not null` store-backed column reads back `Infinity` with `typeof` `'real'`. Before the fix this returned `null` / `'null'`, which also made a `not null` column hold NULL.

No new test file; no test for the nested-JSON case or the earlier-version read path (both follow from the same codec arms, and the latter has no in-tree fixture).

# What a reviewer should look at

- **The reviver's `$real` arm ordering.** It sits between the `$blob` arm and the legacy `$json` arm. Confirm that is harmless — `$real` and `$json` are distinct keys, so the order between them cannot matter, but the arm does read `obj[REAL_MARKER]` unconditionally for every single-key object, one property read for objects that are not `$real` markers. Negligible by reading; not benchmarked.
- **Write-path cost.** The new arm adds one `typeof` and one `Number.isFinite` per value `replacer` visits — including every string, boolean and object, not only numbers, since the `typeof` test runs first. No benchmark was run; by reading this is a few machine instructions per cell.
- **Claims I verified by inspection only.** The ticket's scratch-run findings about earlier-version records carrying `$real` / `$$real` user keys were not re-checked in-tree; the behaviour follows from the key patterns and the `NOTE:` records it, but nothing asserts it.
- **`docs/types.md` headroom.** 53 words left. If the reviewer wants more margin, that is a separate concern (the file is on the docs size ratchet, and `docs/invariants.md` is 14 words from the cap) — not something this ticket should absorb.
- **Out of scope by design.** The sibling defects named in the implement ticket were not touched: `bug-sync-nonfinite-real-replicates-as-null`, `bug-materialized-view-merges-nonfinite-and-null-groups`, `bug-nonfinite-real-primary-keys-collide-in-change-log`. Primary-key and index byte encoding (`encodeNumeric`) already carries non-finite values and was not changed.
