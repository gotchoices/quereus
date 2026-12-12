description: A content store can now report "this machine does not hold that content yet" with an error an application can recognise, carrying its own numeric status code so it is never confused with a missing table or a write conflict.
architecture: docs/errors.md
files:
  - packages/quereus/src/common/types.ts          # StatusCode.UNAVAILABLE = 31
  - packages/quereus/src/common/errors.ts         # ContentUnavailableError, beside ContentCorruptError
  - packages/quereus/src/vtab/content-store.ts    # doc comment on ContentStore.read
  - packages/quereus/src/index.ts                 # export on the errors line
  - docs/errors.md                                # class bullet, StatusCode row, enum-origin sentence
  - docs/module-content-store.md                  # engine-additions table, [D6], [U1], § Errors, § Current limitations
----

Decided `Nathan Allan, 2026-12-12`: option A — add status code `UNAVAILABLE` (31) and an error class `ContentUnavailableError` that carries it. No decision note. Option B (reuse `NOTFOUND`, recognise by class) was declined, so no accepted-tradeoff `NOTE:` was added at the class — the chosen option is the one now in the code and the docs explain why the code is its own.

## What landed

`StatusCode.UNAVAILABLE = 31` after `UNSUPPORTED = 30` in `packages/quereus/src/common/types.ts`. Nothing else in the repository enumerates the members.

`ContentUnavailableError` in `packages/quereus/src/common/errors.ts`, immediately after `ContentCorruptError`:

- extends `QuereusError`, carries `StatusCode.UNAVAILABLE`, sets `name = 'ContentUnavailableError'` and fixes the prototype, as the neighbouring classes do;
- `readonly ref: string` and `readonly locality: Exclude<ContentLocality, 'here'>` — so `'here'` is not constructible;
- default message `Content '<ref>' is not available on this machine (<locality>)`; `message` and `cause` both optional, the module's own error going in `cause`;
- `ContentLocality` arrives as a **type-only** import from `../vtab/content-store.js`. That file already imports `MisuseError` from `../common/errors.js`, so the pair is a cycle at the module-graph level but not at runtime — the type import erases. Worth a reviewer's eye: it is the only import `errors.ts` has outside `common/`.

Exported from `packages/quereus/src/index.ts` on the existing errors line, between `ContentCorruptError` and `RelationNotFoundError`.

`ContentStore.read`'s one-line doc comment in `packages/quereus/src/vtab/content-store.ts` became a block comment with the added sentence: "Bytes this machine does not hold, and did not fetch, end the read with `ContentUnavailableError`."

`docs/errors.md`: the class bullet, placed after the `ContentCorruptError` bullet; the `UNAVAILABLE` row in "Commonly Used Codes" after `UNSUPPORTED`; and the "mirrors SQLite's result codes" sentence now reads "mirrors SQLite's result codes for values 0 through 28. `SYNTAX` (29), `UNSUPPORTED` (30) and `UNAVAILABLE` (31) are Quereus's own and have no SQLite counterpart." That sentence is slightly broader than the ticket asked for — it pins the SQLite-parity range as well as naming the three Quereus-only members. It matches the enum as it stands.

`docs/module-content-store.md`: a row in § What the engine adds; `ContentUnavailableError` named in `[D6]` where the text said "the not-on-this-machine error"; `[U1]`'s "Reading it reports not on this machine" now reads "Reading it ends with `ContentUnavailableError`"; a row in § Errors; and the § Current limitations bullet "There is no error class yet for content that is not on this machine" removed.

## Tests

None added, as the ticket specified. The change is one enum member, one error class with two assigned fields, and documentation — no branching to pin, and the class's own invariant (`locality` is never `'here'`) is enforced by its parameter type, which `yarn lint`'s `tsc` pass checks. `content-store-conformance-suite` is the ticket that will assert a store raises this class; it matches by class and `name`, never by number.

## What a reviewer should check

- The type-only cycle `errors.ts` ↔ `content-store.ts` above. It compiles and the built bundles are fine, but a reviewer may prefer `ContentLocality` to live somewhere both can import from without the cycle.
- `UNAVAILABLE = 31` is a public, Stable-tier name from the moment it releases (`docs/.stability.json` puts `docs/errors.md` in Stable), and the decision record says removing or renumbering it would need a major release. Worth confirming 31 is the value anyone else is assuming: nothing in the tree reserves it, and the enum had no member past 30.
- The name `UNAVAILABLE` is deliberately general, not content-specific, so a later "known but not on this machine" answer for something other than content can reuse the code. Only the docs tie it to content.
- Nothing in any package compares a caught error's `code` with `NOTFOUND` or `UNAVAILABLE` (the five numeric-code branches match `BUSY`, `CONSTRAINT`, `MISMATCH` and `UNSUPPORTED`), so no existing behaviour changes.
- No class is raised anywhere yet: no store in this repository provides content, so `ContentUnavailableError` has no construction site in the tree. That is expected — the contract ticket left the capability for modules outside this repo — but it means the class's message and fields are unexercised by any running code.

## Validation run

`yarn docs:check` (OK — links resolve, sizes within ratchet), `yarn build` (clean), `yarn lint` (clean; the quereus package's eslint plus the `tsconfig.test.json` type pass), `yarn test` (exit 0, full workspace sweep, 13m55s). No pre-existing failures surfaced.
