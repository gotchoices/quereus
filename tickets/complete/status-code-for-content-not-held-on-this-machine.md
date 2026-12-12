description: A content store can now report "this machine does not hold that content yet" with an error an application can recognise, carrying its own numeric status code so it is never confused with a missing table or a write conflict.
architecture: docs/errors.md
files:
  - packages/quereus/src/common/types.ts          # StatusCode.UNAVAILABLE = 31
  - packages/quereus/src/common/errors.ts         # ContentUnavailableError, beside ContentCorruptError
  - packages/quereus/src/vtab/content-store.ts    # doc comment on ContentStore.read
  - packages/quereus/src/index.ts                 # export on the errors line
  - docs/errors.md                                # class bullet, StatusCode row, enum-origin sentence
  - docs/module-content-store.md                  # intro count, engine-additions table, [D6], [U1], § Errors, § Current limitations
----

Decided `Nathan Allan, 2026-12-12`: option A — add status code `UNAVAILABLE` (31) and an error class `ContentUnavailableError` that carries it. Option B (reuse `NOTFOUND`, recognise by class) was declined.

## What landed

`StatusCode.UNAVAILABLE = 31` after `UNSUPPORTED = 30` in `packages/quereus/src/common/types.ts`.

`ContentUnavailableError` in `packages/quereus/src/common/errors.ts`, immediately after `ContentCorruptError`: extends `QuereusError`, carries `StatusCode.UNAVAILABLE`, sets `name = 'ContentUnavailableError'` and fixes the prototype as its neighbours do; `readonly ref: string` and `readonly locality: Exclude<ContentLocality, 'here'>`, so the `'here'` case is unconstructible; default message `Content '<ref>' is not available on this machine (<locality>)`, with `message` and `cause` both optional and the module's own error going in `cause`. `ContentLocality` arrives as a type-only import from `../vtab/content-store.js`.

Exported from `packages/quereus/src/index.ts` on the existing errors line. `ContentStore.read`'s doc comment in `packages/quereus/src/vtab/content-store.ts` gained the sentence naming the class.

`docs/errors.md`: the class bullet after the `ContentCorruptError` bullet; the `UNAVAILABLE` row in "Commonly Used Codes"; and the enum-origin sentence, now "mirrors SQLite's result codes for values 0 through 28. `SYNTAX` (29), `UNSUPPORTED` (30) and `UNAVAILABLE` (31) are Quereus's own and have no SQLite counterpart."

`docs/module-content-store.md`: a row in § What the engine adds; the class named in `[D6]` and `[U1]` where the text said "the not-on-this-machine error"; a row in § Errors; the § Current limitations bullet "There is no error class yet for content that is not on this machine" removed; and (in review) the intro's count of the engine's additions corrected from "one error class" to "two error classes".

No class is raised anywhere yet: no store in this repository provides content, so the class has no construction site in the tree. That is the capability the contract ticket left for modules outside this repo. `content-store-conformance-suite` is the ticket that will assert a store raises it, matching by class and `name`, never by number.

## Review findings

Read the implement diff (`ticket(implement): status-code-for-content-not-held-on-this-machine`) before the handoff summary.

**Checked, clean:**

- **The enum addition.** Nothing else in the tree enumerates `StatusCode` members — no code-to-name map, no switch over the enum, no serialization of codes onto a wire; the only other mentions type an array as `StatusCode[]` in three ALTER-conformance specs. Verified independently that values 0 through 28 really are SQLite's result codes (`SQLITE_OK` through `SQLITE_WARNING`), so the new parity sentence in `docs/errors.md` is accurate rather than merely plausible, and 31 was free.
- **Class shape** against its three nearest neighbours (`ContentCorruptError`, `MisuseError`, `RelationNotFoundError`): `name`, prototype fix, `cause` pass-through, optional-message default, readonly fields — all consistent. `Exclude<ContentLocality, 'here'>` agrees with the contract: `[S2]` makes content this machine knows nothing about `'unknown'`, and `[D8]` limits a single-machine store to `'here'` or `'unknown'`, so every store has a legal value to report and none needs `'here'`.
- **Export surface.** Grepped every `ContentCorruptError` site repo-wide (`src/index.ts`, the `docs/errors.md` bullet, both `module-content-store.md` tables, `[D6]`); the new class appears at each. No other package re-exports engine error classes and there is no public-API snapshot to update, so those are the whole surface.
- **Existing error-code consumers.** Four `e.code === StatusCode.X` branches exist in the tree (`BUSY` twice, `CONSTRAINT`/`MISMATCH` twice, `UNSUPPORTED` once). None reaches `NOTFOUND` or `UNAVAILABLE`, so no existing behaviour shifts. (The handoff said five; it is four — immaterial either way.)
- **Stability tiers.** `docs/errors.md` is Stable and `docs/module-content-store.md` Experimental; the class bullet carries the same inline "Experimental" marker its sibling does, so the Stable-tier commitment lands on the numeric code alone, which is what the decision intended.
- **`docs/invariants.md`** carries no entry for any sibling error class, so none was owed here.
- **The type-only cycle the handoff flagged.** Verified in the build output, not just on the page: `packages/quereus/dist/src/common/errors.js` imports only `./types.js` and `./constants.js`, so the content-store import is fully erased and the module graph has no runtime edge. Only `errors.d.ts` carries the reference.

**Found and fixed inline (minor):** `docs/module-content-store.md`'s intro enumerated the engine's additions as "…one method on the table handle, and one error class". There are two now. Corrected.

**Tripwire recorded:** a `NOTE:` at the import in `packages/quereus/src/common/errors.ts` — type-only on purpose, because `content-store.ts` imports `MisuseError` from there and a value import would close a runtime cycle through the package's most-imported module. If the import ever needs a value, move `ContentLocality` into `common/` rather than converting it in place.

**Declined after checking, no action:**

- **Relocating `ContentLocality` into `common/`**, which the handoff invited a reviewer to prefer. Type-only cross-layer imports out of `common/` are established practice here: `common/datatype.ts` imports from `parser/ast.js` and `types/logical-type.js`, `common/types.ts` from `runtime/types.js`, and `common/type-inference.ts` takes *values* from `types/builtin-types.ts`, which imports back from `common/types.ts`. Splitting the content-store contract across two files to avoid an edge that does not exist at runtime costs more than it buys. Recorded as the tripwire above instead.
- **`docs/errors.md` "Commonly Used Codes" row order**: `FORMAT` (24) sits after `UNSUPPORTED` (30). Pre-existing, cosmetic, untouched by this diff — left alone rather than widening it.
- **The abridged `interface ContentStore` code block** in `module-content-store.md` still shows the one-line `read` comment the source has since expanded. The block is abridged throughout (it also drops the helper notes), and `[D6]` in the same document is the normative statement of which error a read ends with.
- **§ The holding period** still says a reclaimed-then-committed row "reads as not on this machine" in prose rather than naming the class, but it cites `[U1]`, which now names it.

**No new ticket filed.** Nothing met the filing bar: the one defect found was a two-word documentation correction, and the one conditional concern is a tripwire by definition.

**Tests: none added, and that is the right call.** `packages/quereus/test/content-store-contract.spec.ts` states its own bar in its header — it covers the two engine-side rules that have branching behind them and explicitly declines declarations — and `ContentCorruptError`, the class this one mirrors, has no test either. The only branch in the new class is `message ?? default`, a message string; the invariant that `locality` is never `'here'` is enforced by the parameter type, which `yarn lint`'s `tsc` pass checks on every call site.

## Validation run

`yarn docs:check` (OK — links resolve, sizes within ratchet, tiers declared), `yarn lint` (clean, 1m55s), `yarn build` (clean), `yarn typecheck` (clean, 1m25s), `yarn test` (exit 0, full workspace sweep, 13m05s — the only `failing`-matching strings in the log are the `failingKv` fixture in `quereus-sync`'s `sync-manager.spec.ts`). No pre-existing failures surfaced.
