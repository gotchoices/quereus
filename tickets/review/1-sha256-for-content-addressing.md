description: A hash that turns content bytes into a short, repeatable fingerprint was added to the engine, so that identical content always gets the same reference and different content never does. It runs the same on every platform the engine supports.
architecture: docs/module-content-store.md
files:
  - packages/quereus/src/util/sha256.ts            # new: the implementation (Sha256 class + sha256 function)
  - packages/quereus/test/util/sha256.spec.ts      # new: published vectors, chunking, single-use refusal
  - packages/quereus/src/index.ts                  # exports Sha256 and sha256
  - docs/module-content-store.md                   # § Rejected alternatives clause corrected
difficulty: easy
----

# Review: SHA-256 for content addressing

## What landed

`packages/quereus/src/util/sha256.ts` implements SHA-256 (FIPS 180-4) with no platform dependency — no `Buffer`, `crypto`, `crypto.subtle`, `TextEncoder`, `Blob` or `ReadableStream`. It uses `Uint8Array`, `DataView` and ES5 integer operators only (SHA-256 needs no multiplication, so `Math.imul` is not used).

Two exports, both re-exported from `packages/quereus/src/index.ts`:

- `class Sha256` — `update(chunk: Uint8Array): void` and `digest(): Uint8Array`. Streaming: a 64-byte block buffer carries a partial block between `update` calls, so chunk boundaries are invisible to the digest. Single use — `digest()` sets a `spent` flag and a later `update` or `digest` throws `MisuseError`.
- `function sha256(bytes: Uint8Array): Uint8Array` — one-shot wrapper.

The 64-bit length field is written from the byte count rather than assuming the high word is zero: `high = floor(byteCount / 2^29)`, `low = (byteCount % 2^29) * 8`. The modulo keeps both terms exact for byte counts up to 2^53, so a multiplication by 8 never loses precision — this is the part to check if you check one arithmetic detail.

The docs clause in `docs/module-content-store.md` § Rejected alternatives that said the engine has no cross-platform collision-resistant hash now says it has one (`util/sha256.ts`) but that the hash is the smallest part of fixing a reference format. The entry's conclusion is unchanged.

## Tests added

`packages/quereus/test/util/sha256.spec.ts`, 9 cases:

| Test | What it verifies |
| --- | --- |
| four `published vectors` cases | The algorithm itself against FIPS 180-4: empty message, `"abc"`, the 56-byte 448-bit message, and one million `"a"` (the last also exercises many blocks and the length field past one block). |
| `is unaffected by chunk size` | The block buffer: the same message hashed as one chunk and as 1/63/64/65/100-byte chunks all give one digest. This is the part the published vectors do not reach. |
| `ignores empty chunks` | A zero-length `update` changes nothing. |
| `reads chunks through their own view offsets` | `update` indexes through a `subarray`'s own offsets, not the backing `ArrayBuffer` — every chunk is a window at byteOffset 7 into one buffer. |
| `refuses update() after digest()` / `refuses a second digest()` | The single-use contract throws rather than returning a wrong digest. |

Nothing else — the class has no further branching worth pinning.

## Validation run

- `yarn workspace @quereus/quereus run lint` — clean (eslint + `tsc -p tsconfig.test.json --noEmit`).
- `yarn build` — clean.
- `yarn docs:check` — "Docs OK"; the word-count warnings it prints are pre-existing and about other files.
- `yarn test` — exit 0, no failures, 14m55s. The new spec runs 9 passing in 37ms on its own.

## Known gaps for the reviewer

- **Correctness rests on the four published vectors plus the chunking test.** There is no cross-check against Node's `crypto.createHash('sha256')`, deliberately: a test that compared the two would have to import `node:crypto` into a suite that is meant to prove the implementation needs no platform API. A reviewer who wants extra assurance can run such a comparison ad hoc without committing it. The one-million-`a` vector does cover 15,625 blocks, so an error in the compression function or the schedule would not survive it.
- **Lengths past 4 GiB are verified by argument, not by a test.** Hashing 4 GiB in a test is not agent-runnable. The arithmetic is stated above; check it by reading rather than by running.
- **`update` consuming its argument before returning** (the content-store contract's [P1], which lets a caller refill the chunk) is verified by inspection: `compress` reads the chunk in place within the call and `block.set` copies the remainder, so no reference to the argument outlives `update`. Confirm by reading `update`.
- **`toBase64Url` was not reused** — the ticket asked for no second base64 encoder, and this file needs none: the API is bytes in, bytes out, so the caller that wants a short string calls `toBase64Url` from `util/hash.ts` itself. Nothing in `util/hash.ts` was changed.
- **No caller yet.** The first consumer is `content-store-for-memory-tables`; this ticket only adds the primitive and its export.
