description: A table kept in persistent storage used to silently turn an infinite or not-a-number value into "no value" when saving a row; it now stores all three and reads them back unchanged.
architecture: docs/types.md#numeric-types
files:
  - packages/quereus-store/src/common/serialization.ts        # the fix: `$real` marker (replacer arm, reviver arm, both key patterns), module header, NOTE above COLLIDING_KEY
  - packages/quereus-store/test/serialization.spec.ts          # widened generator, corrected "should handle special float values", three non-finite statistics shapes, the `$real` payload guard test
  - packages/quereus-store/test/column-coercion.spec.ts        # one store-backed SQL case in the "REAL affinity" block
  - packages/quereus/test/logic/22-boundary-values.sqllogic    # review: dropped the `using memory` workaround this fix retires
  - docs/types.md                                              # REAL section, one Storage bullet
  - docs/store.md                                              # "Row Serialization": marker listed, escaping sentence, earlier-version paragraph
  - AGENTS.md                                                  # review: Build & Test — `yarn test:store` reads quereus-store's built `dist`
----

# What landed

A store-backed row used to lose `NaN`, `+Infinity` and `-Infinity`. The extended-JSON codec in `packages/quereus-store/src/common/serialization.ts` had replacer arms only for `bigint` and `Uint8Array`, so `JSON.stringify` wrote all three non-finite numbers as the literal `null` — and a `real not null` column ended up holding NULL. The fix (`ticket(implement): bug-store-nonfinite-real-stored-as-null`) adds a third marker, `{"$real": "NaN" | "Infinity" | "-Infinity"}`:

- `REAL_MARKER` and `NON_FINITE_BY_TEXT` (the three texts, looked up by own key) beside the existing markers.
- `replacer`: one arm, `typeof value === 'number' && !Number.isFinite(value)`, after the `Uint8Array` arm and before the plain-object arm, so it is reached before key escaping.
- `reviver`: a single-key `$real` object whose value is one of the three texts revives to that number, matched with `Object.hasOwn` so a payload of `toString` or `__proto__` cannot match an inherited property. Any other `$real` payload falls through to the ordinary key-unescape path.
- `COLLIDING_KEY` / `ESCAPED_KEY` gained `real`, so a user JSON key `$real` escapes to `$$real` on write and restores on read — this is what keeps a user value `{"$real":"NaN"}` from reading back as a number.
- `serializeStats` / `deserializeStats` share the same pair, so persisted column statistics (`minValue`, `maxValue`, histogram `upperBound`) keep non-finite bounds with no further change.
- `needsReviver` unchanged: every marker is a single-key object and so serializes with the literal `{"$` sigil the gate looks for.

`-0` still writes as `0` (not a marker case). Verified during review that this stays unobservable: `numberArithmetic` in `packages/quereus/src/runtime/emit/binary.ts` maps every non-finite arithmetic result to NULL, so `1.0/v` cannot distinguish `-0` from `0`, and `compareNumericTotal` ranks them equal.

An accepted-tradeoff `NOTE:` above `COLLIDING_KEY` records the exposure that adding `$real` to the key patterns creates for rows written earlier, the same way the earlier `$bigint`/`$blob`/`$json` escaping change did.

# Review findings

Read the implement diff before the handoff, then checked the codec by reading and running it, and swept the interactions the change reaches.

## Checked and sound — no finding

- **Marker versus user-data ambiguity.** `$real` escaping is injective (`$real` to `$$real` to `$$$real`) and `ESCAPED_KEY` inverts it, so no user JSON can present a marker shape and no escaped key can be mistaken for a genuine one. Covered by the widened round-trip properties.
- **Reviver arm ordering.** The `$real` arm sits between `$blob` and the legacy `$json` arm. Harmless: the keys are distinct, and only a single-key object reaches any arm.
- **The `needsReviver` gate.** Every marker position was traced — a top-level `serializeValue(NaN)` (`{"$real":"NaN"}`), a row cell (`[1,{"$real":"NaN"},"a"]`), an array element, and a value nested in user JSON all carry `{"$`. No marker can slip the gate.
- **Key and index bytes.** `encodeNumeric` / `writeSortableDouble` (`encoding.ts`) already carried non-finite doubles, with NaN on the all-zero pattern strictly below `-Infinity`; `json-key.ts` already encoded `1e400` as a distinct `+Infinity` node. Nothing to change there, and the row value now agrees with the key bytes it had been contradicting.
- **The LevelDB provider.** Stores raw bytes (`valueEncoding: 'view'`), no second encode, so the fix reaches the real backend unchanged — confirmed by the store-mode logic run below.
- **The bundle codec.** `packages/quereus-bundle/src/value-codec.ts` already writes `.nan` / `.inf`, so the implement ticket was right that `docs/bundle.md` needed no change; its round-trip claim is now reachable rather than vacuous for a store-backed source table.
- **One row codec only.** A `JSON.stringify` sweep over `packages/quereus-store/src` found no second row or value serializer that would need the same arm.
- **Site claims on the board.** Nothing open claims these files. The three sibling defects named as out of scope are all accounted for: `bug-sync-nonfinite-real-replicates-as-null` and `bug-materialized-view-merges-nonfinite-and-null-groups` sit in `backlog/`, and `bug-nonfinite-real-primary-keys-collide-in-change-log` has already landed and is in `complete/`.
- **The accepted tradeoff in `deserializeRow`** (the reviver gate infers from decoded text rather than a write-time flag byte) was left alone: its stated revisit condition is "only if the row codec is being opened anyway", and adding one arm to an existing format does not trip it.

## Found and fixed in this pass

- **A workaround this fix was supposed to retire was left in place.** `packages/quereus/test/logic/22-boundary-values.sqllogic` pinned its whole NaN-ordering block to `using memory`, with a comment naming this ticket and the instruction "Drop the clause once that ticket lands". Dropped it and rewrote the comment. The block now runs on the store leg too — verified green against the LevelDB backend behind the isolation layer, including the `unique (val, grp)` index whose leading column holds the NaN.
- **The random generator contradicted its own comment.** The comment claimed one draw in four is non-finite; the code drew one in two, halving finite-number coverage in that arm. Rebalanced to the one-in-four the implement ticket specified.
- **The `Object.hasOwn` guard was unverified.** It is an explicit part of the fix and nothing exercised it, because the writer escapes a user `$real` key — the only way to reach a non-matching payload is a record written before `$real` joined the key patterns. Added one edge-case test over hand-written records (`$real` payloads `toString`, `__proto__`, `constructor`, `nan`, `infinity`, the empty string, and non-string `5` / `null` / `{"a":1}`). Mutation-checked: swapping the guard for `NON_FINITE_BY_TEXT[text] !== undefined` fails it, which is the case that would hand a `Function` back to a caller typed `SqlValue`.
- **`reviver` read `obj[REAL_MARKER]` before testing the key**, unlike the two arms above it. Moved the read inside the key test.
- **A stale comment.** `needsReviver`'s `NOTE:` still said a scanned row means "any bigint or blob column"; it now names the non-finite real too, and the paragraph is re-wrapped.
- **`docs/store.md`** had the wrap left ragged by the inserted clause, and recorded only half the earlier-version story — the bare-`null` loss, but not the user-key exposure the code `NOTE:` carries. Added one sentence for it: this doc is where a reader goes for row serialization, and a code comment is not visible to them.
- **`AGENTS.md`, Build & Test.** Recorded the trap that briefly made this review look like it had found a live defect: `yarn test:store` loads `@quereus/store` through the package entry, i.e. its built `dist`, so a `src` edit there is invisible to that leg until the package is rebuilt — while the package's own `test` script imports `src` directly and needs no build. A stale `dist` therefore reads as a genuine store-mode failure. The implement pass never ran the store-mode leg, which is where this fix's user-visible payoff lives.

## Tickets filed — none, and why

Every finding above was minor and resolved in this pass. Nothing surfaced a class-level invariant or a latent defect needing its own ticket: the three sibling serializers with the same shape of defect already have tickets, and the one architectural rung worth climbing — a general round-trip property over every value type — is what `serialization.spec.ts`'s two properties already are, so the fix widened them rather than needing a new one.

## Tripwires recorded — none, and why

No concern found was conditional. The `AGENTS.md` line is a definite workflow fact, not an "if X then Y". `docs/types.md` sits 53 words under the 12,000-word cap, which `yarn docs:check` prints on every run — that warning is already the tripwire, and a second copy in a comment would only go stale. One correction for accuracy: the handoff worried that a sibling ticket still needed room in that file, but that sibling had already landed before this one, so its words are inside the 11,947 and nothing pending is competing for the headroom.

# Validation

- `yarn workspace @quereus/store run test` — **2030 passing, 0 failing** (2029 before the added guard test).
- `yarn workspace @quereus/store run typecheck` — exit 0.
- `yarn lint` — clean across the workspace.
- Logic suite, memory mode (`packages/quereus/test/logic.spec.ts`) — **406 passing**.
- Logic suite, store mode (`QUEREUS_TEST_STORE=true`, LevelDB backend) — **399 passing, 7 pending, 0 failing**, after `yarn workspace @quereus/store run build`.
- `yarn docs:check` — passes. `docs/types.md` 11,947 words; `docs/store.md` 11,307.
