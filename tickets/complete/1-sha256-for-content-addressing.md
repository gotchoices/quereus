description: A hash that turns content bytes into a short, repeatable fingerprint was added to the engine, so that identical content always gets the same reference and different content never does. It runs the same on every platform the engine supports.
architecture: docs/module-content-store.md
files:
  - packages/quereus/src/util/sha256.ts            # the implementation (Sha256 class + sha256 function)
  - packages/quereus/test/util/sha256.spec.ts      # published vectors, chunking, view offsets, single-use refusal
  - packages/quereus/src/index.ts                  # exports Sha256 and sha256
  - docs/module-content-store.md                   # § Rejected alternatives clause corrected
difficulty: easy
----

# Complete: SHA-256 for content addressing

## What landed

`packages/quereus/src/util/sha256.ts` implements SHA-256 (FIPS 180-4) with no platform dependency — no `Buffer`, `crypto`, `crypto.subtle`, `TextEncoder`, `Blob` or `ReadableStream`. `Uint8Array`, `DataView` and ES5 integer operators only.

Two exports, both re-exported from `packages/quereus/src/index.ts`:

- `class Sha256` — `update(chunk: Uint8Array): void` and `digest(): Uint8Array`. Streaming: a 64-byte block buffer carries a partial block between `update` calls, so chunk boundaries do not affect the digest. Single use — `digest()` spends the object and a later `update` or `digest` throws `MisuseError`.
- `function sha256(bytes: Uint8Array): Uint8Array` — one-shot wrapper.

The 64-bit bit-length field is written from the byte count rather than assuming a zero high word: `high = floor(byteCount / 2^29)`, `low = (byteCount % 2^29) * 8`, both terms exact for byte counts up to 2^53.

`docs/module-content-store.md` § Rejected alternatives no longer says the engine has no cross-platform collision-resistant hash; the entry's conclusion (the reference format is more than a hash) is unchanged.

The first consumer is `content-store-for-memory-tables`, still in `plan/`. This ticket added the primitive and its export, nothing that calls it.

## Review findings

Implement commit reviewed: `ticket(implement): sha256-for-content-addressing`.

### Checked by running, nothing found

- **Differential comparison against `node:crypto`** — 610 digests compared: every message length from 0 to 200 bytes, plus 255, 256, 511, 512, 513, 1,000, 4,096 and 65,535, each as one chunk; and 400 random messages under 700 bytes fed through `update` in randomly sized chunks of 0–79 bytes, with an empty chunk appended. Zero mismatches. This reaches every padding boundary the four committed vectors do not — 55/56/57 bytes (the length field just fits, exactly fits, or forces an extra block) and the same three around 119/120/121. Run ad hoc from the scratchpad, not committed, for the reason the handoff gives: a committed test that imported `node:crypto` would undercut a suite whose point is that the implementation needs no platform API.
- **The 64-bit length high word, which the handoff left "verified by argument, not by a test"** — now verified by measurement. 536,883,257 bytes (2^29 + 12,345, past the first length whose bit-length high word is non-zero) hashed through both `Sha256` and `node:crypto` in 1 MiB chunks: digests identical (`565174d5cdcefcc42d1395e57aa105288497d582db581f1993e7eb9371d16513`). Not committed as a test — roughly 40 seconds of runtime for one assertion does not pay for itself, and the differential run above covers the rest of the arithmetic.
- **Lint, build, docs, tests** — `yarn lint` (all workspaces) exit 0; `yarn build` exit 0; `yarn docs:check` "Docs OK" (its word-count warnings are pre-existing and name other files); `packages/quereus`'s own suite 11,442 passing / 23 pending / 0 failing, with the 9 SHA-256 cases passing in 60 ms on their own; root `yarn test` exit 0 in 17m 8s with no failures. The only change made after that run was the file-header `NOTE:` below, which is a comment; `yarn workspace @quereus/quereus run lint` (eslint plus `tsc -p tsconfig.test.json --noEmit`) was re-run clean afterwards.

### Checked by reading, nothing found

- **`update` consumes its argument before returning** (the content-store contract's [P1]) — `compress` indexes `data[j]` in place within the call and `block.set` copies the tail, so no reference to the argument outlives `update`. Confirmed.
- **The padding branch cannot overflow the block** — `update` compresses whenever the buffer reaches 64, so `blockLength` is at most 63 on entry to `digest` and `block[blockLength++] = 0x80` always lands in range; the `> BLOCK_BYTES - 8` test forces an extra block only at 57 or more, leaving 56 to place the length in the same block.
- **Duplication** — the only other SHA-256 in the tree is `packages/plugin-loader/src/node-remote.ts:154`, deliberately Node's own in a Node-only file that pins fetched plugin-module bytes. Not a duplicate to collapse. `util/hash.ts` was left alone and no second base64 encoder was written; the API is bytes in, bytes out, so a caller wanting a short string calls `toBase64Url` itself.
- **Docs** — `docs/module-content-store.md:293` was the only place in `docs/` or any package README claiming the engine lacked such a hash, and it was corrected. `docs/architecture.md` describes `util/` as "Miscellaneous utilities" without enumerating files, so it needs no edit.
- **Tests** — 9 cases, none restating the implementation and none verifying a mock, so none cut. The chunking and view-offset cases pin the two behaviours the published vectors cannot reach; the two single-use cases pin two distinct branches.
- **Source hygiene, type safety, working memory** — one file, 184 lines (`wc -l`); comments state constraints (why no platform API, why the high word is derived) rather than narrating statements. No `any`, no non-null assertions. Working memory is constant whatever the message size: one 64-byte block, one 64-word schedule, eight state words.

### Minor, fixed in this pass

- **An unstated invariant in `update`.** The final `this.block.set(chunk.subarray(offset), 0)` writes at offset 0, which is correct only because `blockLength` is necessarily 0 there — either the buffer was empty on entry, or the branch above filled and compressed it. Nothing said so, and an edit that broke the invariant would silently produce wrong digests with no test failure (the digest would still be self-consistent). Added two lines stating why 0 is right.
- **The single-use tests asserted on message text only.** `to.throw(/single use/)` passes for any error carrying that phrase, while the contract names `MisuseError`. Tightened both to `to.throw(MisuseError, /single use/)`, matching `test/boundary-validation.spec.ts`.

### Tripwire recorded

- **Throughput against a native implementation.** Measured 93 MiB/s for `sha256` versus 352 MiB/s for `node:crypto` on 32 MiB under Node 24 — about 3.8x slower. Irrelevant now (no caller), and the right trade for a digest that must be identical on Hermes and NativeScript. Parked as a `NOTE:` in the file header of `packages/quereus/src/util/sha256.ts`: if hashing large content ever shows up as a bottleneck on Node, a caller can select `node:crypto` behind a platform check, and because the digest is the same either way no stored reference changes.

### Tickets filed

None. Nothing reached the filing bar: the one claim the handoff left unverified is now verified by measurement, no latent defect was found, and the remaining unverified claim — behaviour under Hermes and NativeScript — rests on the file touching no platform API at all, which both the type check and a read confirm.
