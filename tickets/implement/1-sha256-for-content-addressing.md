description: A short reference to large content kept outside a table row has to be derived from the content's own bytes, so that identical content always gets the same reference and different content never does. The engine has no hash strong enough to promise that on every platform it runs on, so add one.
architecture: docs/module-content-store.md
files:
  - packages/quereus/src/util/hash.ts            # today's hashing utilities: fnv1aHash over a string, and toBase64Url, which this reuses
  - packages/quereus/src/util/sha256.ts          # new: the implementation
  - packages/quereus/test/util/sha256.spec.ts    # new: the published test vectors
  - packages/quereus/src/index.ts                # the package's export list
  - docs/module-content-store.md                 # § Rejected alternatives says the engine has no such hash; that sentence stops being true
difficulty: easy
----

# A content hash the engine can run anywhere

## Why

The content-store contract (`docs/module-content-store.md` § What a store guarantees, [P4]) requires that equal bytes give equal references and different bytes give different ones. Every content store therefore needs a function from bytes to a short, collision-resistant value, and the engine has nothing that fits:

- `fnv1aHash` (`packages/quereus/src/util/hash.ts`) takes a **string**, not bytes, and is a 64-bit non-cryptographic hash — fine for a bucket index, not for deciding that two photos are the same photo.
- The only SHA-256 in the repository is Node's (`packages/plugin-loader/src/node-remote.ts:154`), which does not exist in a browser, on React Native (Hermes) or on NativeScript.
- `crypto.subtle` is asynchronous, hashes a whole buffer rather than a stream, and cannot be relied on under Hermes or NativeScript.

The first in-tree content store (`content-store-for-memory-tables`) needs this, and the persistent store (`feat-store-keeps-large-content-outside-its-row-json`) will need the same function — a persistent store's references have to survive a restart, so its derivation must be a pure function of the bytes and nothing else.

SHA-256 was chosen over a faster non-cryptographic hash with a byte comparison behind it. A byte comparison can only tell the caller "these differ", after which the store has to invent a second, history-dependent part of the reference to tell them apart — which makes a reference depend on the order content was stored in, and so unusable by any store whose references must survive a restart or mean the same thing on two machines. A pure digest has none of that machinery.

## What to build

`packages/quereus/src/util/sha256.ts`: SHA-256 (FIPS 180-4) in TypeScript, with a streaming interface, using nothing from the platform.

```typescript
/** Accumulates bytes and produces their SHA-256 digest. Single use: `digest()` ends it. */
export class Sha256 {
	/** Adds `chunk` to the message. Chunks may be any size, including empty. */
	update(chunk: Uint8Array): void;
	/** The 32-byte digest of everything added. Calling `update` or `digest` again throws. */
	digest(): Uint8Array;
}

/** The SHA-256 digest of `bytes`, for a caller that already holds all of them. */
export function sha256(bytes: Uint8Array): Uint8Array;
```

Requirements:

- **Bytes in, bytes out.** No `Buffer`, no `Blob`, no `ReadableStream`, no `TextEncoder`, no `crypto`. `Uint8Array`, `DataView` and `Math.imul` only. A caller hashing text encodes it first.
- **Chunk boundaries are invisible.** `update` buffers a partial 64-byte block between calls, so the digest of one 1,000-byte chunk equals the digest of a thousand 1-byte chunks. This is the one part of the algorithm the published vectors do not reach, and the one most likely to be got wrong — test it directly.
- **Single use.** `digest()` appends the padding and the length to the internal state, so the object is spent afterwards. A second `update` or `digest` throws `MisuseError`; say so in the doc comment rather than silently returning a wrong answer.
- **Lengths past 4 GiB.** The 64-bit length field is written from a byte count that may exceed 2^32; compute the high word from the count rather than assuming it is zero (a memory store will never reach it, a persistent one might).
- **Its own file, not `util/hash.ts`.** That file is two small pure functions; this is a stateful hasher with a block buffer. Reuse `toBase64Url` from it (do not write a second base64 encoder) and leave the rest of it alone.
- **Export `Sha256` and `sha256` from `packages/quereus/src/index.ts`**, beside the other utilities, so a module built outside this repository can derive references the same way.

## Edge cases & interactions

- **The empty message.** `sha256(new Uint8Array(0))` is `e3b0c442…b855`, the published value. Covered by a vector.
- **Messages at and around a block boundary** — 55, 56, 63, 64 and 65 bytes, where the padding either fits in the last block or forces an extra one. Covered by a vector of 56 bytes (the published 448-bit message) and by the chunking test, which crosses 64 and 128.
- **A chunk of length 0 passed to `update`.** Must change nothing. Covered by the chunking test.
- **A chunk that is a view into a larger buffer** (`bytes.subarray(a, b)`). The implementation must read through the view's own offsets, not the underlying buffer's. Verified by a test that hashes the same message once whole and once as subarrays of one backing buffer.
- **A chunk the caller reuses after `update` returns.** `update` must consume the bytes before returning (it copies into its block buffer or processes them), so a caller may refill the chunk — the content-store contract's [P1] relies on this. Verified by inspection: nothing holds a reference to the argument past the call.
- **Calling `digest()` twice**, or `update` after `digest`. Throws. Verified by one assertion in the vectors test.
- **Very large input.** Nothing here buffers the message; working memory is one 64-byte block and eight 32-bit words whatever the size. Verified by inspection.
- **Platforms.** No platform API is touched, so there is nothing per-platform to verify beyond the type check; `Math.imul` and `>>>` are ES5.

## Tests

One spec, `packages/quereus/test/util/sha256.spec.ts`:

- **The published vectors.** The three FIPS 180-4 examples plus the empty message, each asserted as a lowercase hex string:
  - `""` → `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`
  - `"abc"` → `ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad`
  - `"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"` (56 bytes) → `248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1`
  - `"a"` × 1,000,000 → `cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0`
- **Chunk boundaries do not matter.** One message of a few hundred bytes hashed as one chunk, as 1-byte chunks, as 63/64/65-byte chunks, and as subarrays of a single backing buffer — every digest equal to the first, and equal to `sha256()` of the whole.
- **Reuse is refused.** `digest()` then `update` throws; `digest()` twice throws.

Nothing else. The class has no branching worth pinning beyond the above, and a fourth vector would buy nothing the first four do not.

## Docs

`docs/module-content-store.md` § Rejected alternatives, the "Fixing the reference format in the engine" entry, says the engine does not have a collision-resistant hash that runs on Node, browsers, Hermes and NativeScript. It does now. Correct that clause — the entry's conclusion is unchanged (the format is more than a hash, and every module would have to adopt it), so this is one phrase, not a rewrite.

## TODO

- Write `packages/quereus/src/util/sha256.ts`: the compression function, the block buffer, padding, the 64-bit length, `Sha256` and `sha256`.
- Export both from `packages/quereus/src/index.ts`.
- Write `packages/quereus/test/util/sha256.spec.ts` with the four vectors, the chunking cases and the reuse refusal.
- Correct the one clause in `docs/module-content-store.md` § Rejected alternatives.
- `yarn workspace @quereus/quereus run lint`, `yarn build`, `yarn docs:check`, `yarn test`.
