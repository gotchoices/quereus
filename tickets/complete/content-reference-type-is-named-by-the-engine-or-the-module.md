description: The engine now has one standard column type, `contentref`, for a column holding a short reference to large content stored outside the row, so the same table definition works on any storage plugin that can keep such content.
architecture: docs/module-authoring.md
files: packages/quereus/src/types/content-reference-type.ts, packages/quereus/src/types/registry.ts, packages/quereus/src/types/cast-semantics.ts, packages/quereus/src/index.ts, packages/quereus/test/content-reference-column-gate.spec.ts, packages/quereus/test/logic/99.1-cast-syntax-extras.sqllogic, docs/types.md, docs/module-content-store.md
----

# The engine names a standard content-reference type

Implements the decision of `2026-12-13` (option B): the engine registers one standard reference type name; each store still defines and checks its own reference format. `docs/module-content-store.md` § Declaring a reference type was already the specification and needed no change.

## What shipped

`CONTENT_REFERENCE_TYPE` in `packages/quereus/src/types/content-reference-type.ts`, declared exactly as the spec prints it: `name: 'contentref'`, `physicalType: PhysicalType.TEXT`, `contentReference: true`, `supportedCollations: []`, and a `validate` accepting null or a string. No `parse`, `compare`, `collationAware`, `isTextual` or `version` — the file's doc comment says why for each. Added to `BUILTIN_LOGICAL_TYPES` (`types/registry.ts`) and exported from `src/index.ts`. The registry keys on the upper-cased name, so the type resolves under any casing and `getTypeNames()` reports `CONTENTREF`.

One line outside the new file changed: `lenientCast` (`types/cast-semantics.ts`) now routes a parse-less target through `castFallback` instead of passing the operand through, so `cast(42 as contentref)` is NULL rather than the integer 42 inside a TEXT-physical expression. `contentref` is the first parse-less type reachable as a CAST target, which made a dormant representation violation live; the `NOTE:` already at that site prescribed exactly this fix.

Behaviour that changed for existing DDL: `create table t (c contentref)` previously resolved by affinity to BLOB (the name contains no affinity keyword) and now yields a reference column, refused on a module with no content store. Backwards compatibility is not a constraint yet.

## Tests

- `test/content-reference-column-gate.spec.ts` — two cases for the built-in type: refused on a store-less module (naming the column, the type and the module, leaving no table behind), and accepted where there is a store, asserting the column carries `contentReference` and a TEXT `physicalType`, that text and NULL round-trip, that it is seekable by equality, and that writing `42` raises `StatusCode.MISMATCH`. Suite now 8 cases.
- `test/logic/99.1-cast-syntax-extras.sqllogic` — one case added in review for the `lenientCast` change (see findings).

## Review findings

Read the `ticket(implement): content-reference-type-is-named-by-the-engine-or-the-module` diff first, then every file it touched, the sites each of its claims rests on, and the store-side mirror it does not touch. Much of the checking was done by running the engine rather than reading it.

### The deviation: `lenientCast`

**Confirmed necessary and correct, by experiment.** Reverting the line to `if (!type.parse) return value` and re-running under `QUEREUS_REPR_STRICT=1` produces `repr-strict: representation mismatch … declared type contentref admits a string, but the value is a JS number (42) (rule R2)` — so the old path really did ship a value outside the type the expression advertised, and only the `test:repr-strict` leg would ever have said so. With the fix in place the same three casts are clean under repr-strict. The scope question the handoff flagged resolves the same way: `NULL_TYPE` is the only other parse-less built-in, and `crossTypeCoercion` never selects it as a conversion target (its targets are the object side, the `normalizeComparand` side, or the numeric side), so no comparison path reaches it either — the change is inert for every in-tree type but `contentref`.

**Finding — the fix was pinned by nothing, in any leg.** No test exercised a parse-less cast target, so reverting that one line passed `yarn test` *and* would have passed `test:repr-strict`. Fixed: one case added to `test/logic/99.1-cast-syntax-extras.sqllogic`, in the section whose stated subject is already "a failed CAST yields NULL, never the unconverted operand" — the lowest layer that reproduces it, beside the JSON cases making the same point. Verified it fails with the line reverted (`Actual: {"t":"ref-a","n":42}`) and passes with it.

### Verified by running — no defect found

Each of these was a spec guarantee or a handoff claim with no test behind it. Probes were run against a scratch spec and deleted; none is kept as a test, because each exercises logic already covered elsewhere and would only be pinning a declaration.

- **Cast over every storage class.** `cast('abc' as contentref)` → `'abc'`; integer, real, boolean and blob operands → NULL; `typeof` reports `null`; `cast('a' as contentref) = 'a'` is true. Clean under `QUEREUS_REPR_STRICT=1`.
- **Collation, the spec's strongest claim.** `collate nocase` on the column is refused ("type supports no collation other than BINARY"); `collate binary` is accepted; an *index* member's `collate nocase` is accepted silently and keys BINARY, which is what `pkKeyCollationName`'s comment already documents as the only gate. Critically, under `pragma default_collation = nocase` a plain `contentref` primary key still resolves to BINARY and keeps `'A'` and `'a'` as two distinct rows — the session default does not leak in, which is the hazard the spec warns module authors about.
- **`alter column … set data type contentref`** converts a text column's stored values and refuses an integer column's with `Cannot convert value in 'N' to contentref`.
- **`pragma strict_type_names = true`** resolves both the column declaration and a user-written cast.
- **CTAS is not a hole**: `create table … using <module> as select …` is not accepted syntax, so there is no path that mints a reference column from a cast expression behind the gate's back.
- **Store-side agreement**, re-derived rather than taken on trust: `resolveIndexKeyCollations` calls the engine's `pkKeyCollationName`, which for `contentref` returns `'BINARY'` (`logicalTypeCanHoldText` true, `isCollationAware` false); `storeSemanticKeyTransform` returns undefined (`semanticOrdering` unset), so keys are raw strings under BINARY. The persisted bytes and the engine's comparator cannot disagree.
- **Flag readers**: `grep contentReference` over `packages/*/src` returns one behavioural reader (`schema/content-reference-gate.ts:42`), the registry's declaration assertion, and doc comments. Nothing in isolation, change capture or sync reads it.
- **Nothing enumerates the type set**: `getTypeNames()` has exactly one consumer (`test/type-system.spec.ts:103`), and it asserts `include`, not equality. The VS Code grammar carries no type-name list at all (it names no built-in type), and `server/dist` is git-ignored, so no committed artifact needed regenerating.

### Fixed in this pass (minor)

- **`castFallback`'s own doc line** still read "What a CAST produces when the target type's `parse` *rejects* the operand" after gaining a second caller path. Now "…rejects the operand, or defines none."
- **`docs/types.md` § CAST** had the same gap one level up: "When the target type's `parse` throws, `castFallback` …" → "throws or is absent". Three words, inside the 12,000-word cap (11,965 → 11,968, 32 to spare).
- **`docs/types.md:1148`** — the edited sentence gave a compound subject a singular verb ("The built-in `contentref`, and any TEXT type setting `contentReference`, **has** values"). Now "have". Word-neutral.
- **The spec file's header comment was stale**: it still claimed four statements and "no other behaviour to pin", after the suite grew to eight cases pinning the built-in type's declaration as well as the gate.
- **The new MISMATCH assertion re-implemented the `refusal` helper** inline with a different status code. The helper is now `refusalWith(sql, code)`, with `refusal` as the UNSUPPORTED-fixed wrapper every existing call keeps using.

### Checked and deliberately left alone

- **`contentref` is the only built-in whose `name` is spelled lower-case.** Not a defect — `docs/module-content-store.md` prints that spelling, and it is what the gate's error message quotes and a test asserts. Resolution is case-insensitive, and every comparison that could bite (`computeColumnAttributeChange` against the persisted catalog `type`, `backingTypeMatches`) already upper-cases both sides. Recorded as a tripwire instead (below).
- **The 50-line doc comment over a 7-line declaration** restates `docs/module-content-store.md` § The standard type closely. Kept: the comment's value is the code-level pointers the spec cannot carry (`validateAndParse`'s parse-then-validate order, `pkKeyCollationName`, `isBuiltinLogicalType` over `BUILTIN_LOGICAL_TYPES`, `semanticOrdering`), and a declaration whose *absences* carry the semantics has nowhere else to explain them.
- **`docs/types.md` § Special Types gained no `contentref` entry.** The doc is 32 words from a hard cap with no ratchet entry; the one sentence in § Registering Custom Types points at `module-content-store.md`, which is the owning spec. A full entry needs the split that cap is warning about, not this ticket.
- **No invariant added forbidding `collationAware` on a reference type.** It would be wrong: the spec explicitly permits a module whose reference grammar *is* case-insensitive to set `isTextual`. The built-in's own absence of it is explained at its declaration, which is the guard that matters.
- **`yarn test:store` not run**, as in the implement stage: no store source changed, `resolvePkKeyCollations` was read rather than edited, and that leg's wall-clock is out of reach inside a ticket. Its decision was re-derived from source instead (above).

### Tripwire recorded

- `types/content-reference-type.ts`, at the `name:` line: the lower-case spelling is what `schema/catalog.ts` persists as a column's `type` and what `schema/ddl-generator.ts` emits; if a name comparison against either is ever added that does not upper-case both sides, a `contentref` column reads as drifted from its own catalog entry.
- The implement stage's tripwire stands unchanged: the name is reserved by documentation, not by code, and `db.registerType({ name: 'contentref', … })` replaces the built-in realm-wide with only the registry's overwrite warning.

### Nothing filed

No finding reached the filing bar. The one real defect (`lenientCast`) was already fixed by the implementer and is now pinned; everything else was a doc or test-hygiene fix made in place, or a verified non-issue.

## Validation

- `node scripts/check-docs.mjs` — green, `docs/types.md` at 11,968 of 12,000 words.
- `yarn build` — green.
- `yarn lint` — green (eslint plus the `tsconfig.test.json` type pass), re-confirmed with `tsc -p tsconfig.test.json --noEmit` after the final edit.
- `yarn test` from `C:\Projects\quereus` — exit code 0 in 19m 44s, no failures in any leg. The two touched files were also run directly: the gate spec (8 passing) and `logic.spec.ts --grep 99.1` (passing).
