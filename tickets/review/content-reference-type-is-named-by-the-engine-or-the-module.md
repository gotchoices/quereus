description: The engine now has one standard column type, `contentref`, for a column holding a short reference to large content stored outside the row, so the same table definition works on any storage plugin that can keep such content.
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/types/content-reference-type.ts   # NEW — CONTENT_REFERENCE_TYPE
  - packages/quereus/src/types/registry.ts                 # BUILTIN_LOGICAL_TYPES + import
  - packages/quereus/src/index.ts                          # l.216 export
  - packages/quereus/src/types/cast-semantics.ts           # lenientCast — the one deviation from the ticket, read this first
  - packages/quereus/test/content-reference-column-gate.spec.ts  # two new cases
  - docs/types.md                                          # l.1148 sentence, net word change 0
  - docs/module-content-store.md                           # SPEC — unchanged, already correct
----

Implements the decision of `2026-12-13` (option B): the engine registers one standard reference type name; each store still defines and checks its own reference format. `docs/module-content-store.md` § Declaring a reference type was already the specification and needed no change — it is accurate as written.

## What landed

`CONTENT_REFERENCE_TYPE` in the new `packages/quereus/src/types/content-reference-type.ts`, declared exactly as the spec prints it: `name: 'contentref'`, `physicalType: PhysicalType.TEXT`, `contentReference: true`, `supportedCollations: []`, and a `validate` that accepts null or a string. No `parse`, `compare`, `collationAware`, `isTextual` or `version`; the doc comment says why for each. Added to `BUILTIN_LOGICAL_TYPES` in `types/registry.ts` and exported from `src/index.ts` beside `JSON_TYPE`. The registry uppercases names for its key, so the type is reached as `contentref`, `CONTENTREF` or any casing, and `getTypeNames()` reports it as `CONTENTREF`.

## The one deviation from the ticket — read this first

**Edge case 7's premise was wrong, and fixing it required a one-line change outside the new file.** The ticket said casting a non-text value to `contentref` "yields NULL under the lenient cast semantics rather than erroring", citing `castCanYieldNull`. But `castCanYieldNull` only answers *static* nullability. The runtime path, `lenientCast` (`types/cast-semantics.ts`), began `if (!type.parse) return value` — so `cast(42 as contentref)` would have returned the integer `42` inside an expression announced as a TEXT-physical type. That is a physical-representation violation (rule R2 of docs/types.md), caught only under `QUEREUS_REPR_STRICT=1`, which is off by default.

The site already carried a `NOTE:` saying precisely what to do: *"a type with no `parse` defines no conversion, so the operand passes through while the caller still advertises the target type — the very shape castFallback exists to prevent. Unreachable today: NULL is the only builtin without `parse`, and the parser rejects it as a CAST target. If a plugin ever registers a parse-less type, validate here."* `contentref` is the first parse-less type reachable as a CAST target, so the dormant path becomes live with this change — a latent defect, not a tripwire. The fix is the prescribed one: `if (!type.parse) return castFallback(value, type)`, whose default arm keeps the operand when the target's `validate` vouches for it and yields NULL otherwise. The NOTE above the function was rewritten to describe the new behaviour rather than warn about the old.

Net effect, which is what the ticket and the spec both wanted: `cast('ref-a' as contentref)` is a no-op changing only the announced type; `cast(42 as contentref)` is NULL, because a cast must not fabricate a reference.

**What a reviewer should check here.** The change touches a shared site, so it applies to every parse-less type, not only this one. `NULL_TYPE` is the only other built-in without `parse` and the parser rejects it as a CAST target, so nothing else built-in is affected. A *plugin* type registered without `parse` now gets `castFallback` instead of pass-through — the intended semantics, but a behaviour change for any such type outside this repo. No type registered in this repo's own specs is both parse-less and used as a cast target (checked: `announced-result-types`, `binary-op-static-type`, `boundary-validation`, `content-store-contract`, `optimizer/index-nested-loop`, `optimizer/key-set-seek`, `type-system`, and this spec's own `gate_ref`). If a reviewer judges this out of scope, the alternative is to ship the representation violation and file it — I judged a one-line fix the site itself prescribes to be the cheaper correct answer, but it is the call most worth second-guessing in this ticket.

## Tests added

Two cases in `packages/quereus/test/content-reference-column-gate.spec.ts`, which already had the store-less and with-store fixtures and the `refusal` helper. The suite now runs 8 cases, all passing.

| Test | What it verifies |
| --- | --- |
| `refuses the built-in contentref type when the module has no store` | Edge case 2 — `create table … (Content contentref) using storeless` raises `StatusCode.UNSUPPORTED` naming the column, the type `'contentref'` and the module, and leaves no table behind. |
| `accepts the built-in contentref type where there is a store` | Edge case 3 — the same declaration on the with-store fixture succeeds; the column's `contentReference` is true and its `physicalType` is TEXT (so the case cannot pass on a column that fell back to BLOB affinity); a text value and a NULL round-trip, and the column is seekable by equality. |

Together these are the only end-to-end proof that the type is registered, is TEXT, carries the flag, and reaches the gate.

**One assertion beyond the ticket's two cases**, folded into the accept test rather than filed as a third test: writing `42` to the column is refused with `StatusCode.MISMATCH`. The ticket excluded this on the grounds that `validate` "cannot be exercised through SQL at all until a built-in module has a store" — but the spec's own with-store fixture *has* a store (`STUB_STORE`), so the write path is reachable today. The absence of `parse` is the type's most distinctive choice and the spec states it as a guarantee ("Nothing is coerced into a reference"); a future edit adding `parse: valueToText` to make casts friendlier would otherwise break it silently. One assertion, same behaviour as the surrounding test (the column works as declared), no new test.

## Verified by inspection, not by test

Each of these is a claim the ticket asked to be confirmed rather than pinned. A reviewer re-checking them should start from the file and line named.

- **(1) Misdeclaration cannot ship.** `TypeRegistry`'s constructor registers every member of `BUILTIN_LOGICAL_TYPES` through `registerType`, which runs `assertValidContentReferenceDeclaration`. A wrong `physicalType` would throw on the first import of the engine. The green build and every passing suite are the proof.
- **(5) Collation.** `validateCollationForType` (`schema/table.ts:557`) refuses any non-BINARY `collate` on a type whose `supportedCollations` is an empty array, with "type supports no collation other than BINARY". An *index* member's collation passes no type gate (`SchemaManager.buildIndexSchema` normalizes it bare), which is why `pkKeyCollationName`'s hard-coded BINARY is the real guarantee; `contentref` joins `json` and the temporals in the set that comment at `comparison-collation.ts:440-456` already describes.
- **(6) Store-side key encoding agrees.** `resolvePkKeyCollations` (`packages/quereus-store/src/common/pk-key-resolution.ts`) does not re-derive the decision — it calls the engine's `pkKeyCollationName` and only adds the fallback-to-K and uppercasing. For `contentref`: `logicalTypeCanHoldText` is true (TEXT is not in `NEVER_TEXT_PHYSICAL_TYPES`), `collationAware` is unset, so the engine returns `'BINARY'` and the store yields `'BINARY'`. The persisted key bytes and the engine's comparator cannot disagree. **No defect found here** — the ticket asked me to report one if the two had drifted.
- **(8) No new reader of the flag.** `grep contentReference` over `packages/**/src` after the change returns the gate's one read (`schema/content-reference-gate.ts:42`), the registry's declaration assertion, the flag's own declaration, this type's declaration, and four doc comments. `schema/content-reference-gate.ts` is still the only behavioural reader.
- **(9) Derivation stamps.** `typeTokens` (`schema/derivation-stamp.ts`) skips any type for which `isBuiltinLogicalType` is true, which is identity over `BUILTIN_LOGICAL_TYPES`. Membership in that array — not a `version` — is what lets a maintained table over a `contentref` column keep its stamp. Registered with a bare `types.set` instead, every such table would recompute its rows on every open.
- **(12) Nothing enumerates the registered set exactly.** `test/type-system.spec.ts:103` asserts only that `getTypeNames()` *includes* INTEGER, TEXT, REAL and BLOB. No other spec calls `getTypeNames`, and no UI or extension carries a hard-coded type list (grepped the vscode, quoomb-web, quoomb-cli and shared-ui sources for `timespan`: no hits).
- **(13) Isolation, change capture and sync** see a reference column as the text it is; nothing in those packages reads the flag (same grep as (8)).

## Behaviour change worth naming

**(10)** `create table t (c contentref)` previously resolved by affinity: the name matches no affinity keyword (`CONTENTREF` contains none of INT, CHAR, CLOB, TEXT, BLOB, REAL, FLOA, DOUB, BOOL, NUMERIC, DECIMAL), so it hit `inferType`'s BLOB fallback. The same DDL now yields a reference column and is refused on a module with no store. Backwards compatibility is not a constraint yet, so nothing was done about it, but a schema in the wild that happened to spell a blob column `contentref` changes meaning.

**(4)** The stock memory module still has no store, so `create table t (c contentref)` on a plain `new Database()` is refused today. Deliberately not pinned in a test: `content-store-for-memory-tables` will flip it.

## Tripwire recorded

**(11)** `db.registerType({ name: 'contentref', … })` replaces the built-in for every `Database` in the realm, with only the registry's existing overwrite warning. The doc reserves the name; the engine does not enforce it, because built-in names are not protected generally and protecting one arbitrarily is worse than documenting it. Recorded as a `NOTE:` in the type's doc comment (`types/content-reference-type.ts`): if a module is ever found shipping its own definition under this name, make `registerType` refuse replacing a built-in reference type.

## Docs

`docs/types.md:1148` edited in place, net word change **zero** (11,965 words before and after — the doc is 35 words from the 12,000-word cap and has no ratchet entry). The sentence now reads: "The built-in `contentref`, and any TEXT type setting `contentReference`, has values that reference [content kept outside the row](module-content-store.md)." No new § Special Types entry. `node scripts/check-docs.mjs` is green with the same five near-cap notices as before the change.

`docs/module-content-store.md` was not touched: § Declaring a reference type, § What the engine adds, § Current limitations and § Rejected alternatives all describe what now exists.

## Validation run

- `node scripts/check-docs.mjs` — green, notices unchanged from baseline.
- `yarn build` — green.
- `yarn lint` — green (eslint plus the `tsconfig.test.json` type pass over the spec files).
- `yarn test` from `C:\Projects\quereus` — green in 15m57s, exit code 0, zero failures in any leg. The `packages/quereus` leg passes 11,433 cases, the gate spec's 8 among them; the other Mocha legs 879 / 2031 / 484 / 179 / 141 / 118 / 89 / 89 / 78 / 34 / 31 / 22 / 14, and the Vitest legs 119 / 68 / 64.
- Not run: `yarn test:store`. Nothing in this change touches the store package's sources — `resolvePkKeyCollations` was read, not edited — and the store leg's wall-clock makes it out of reach inside a ticket.
