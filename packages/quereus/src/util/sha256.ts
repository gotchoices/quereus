/**
 * SHA-256 (FIPS 180-4) in plain TypeScript.
 *
 * Content stores derive a reference from the content's own bytes, so the digest has to be
 * identical on every platform the engine runs on — Node, browsers, React Native (Hermes) and
 * NativeScript. Node's `crypto` is absent from three of those and `crypto.subtle` is both
 * asynchronous and unavailable under the two mobile runtimes, so this implementation touches no
 * platform API at all: `Uint8Array`, `DataView` and ES5 integer operators only.
 *
 * Kept apart from `util/hash.ts`, which holds small pure functions; this is a stateful hasher.
 *
 * NOTE: measured at ~93 MiB/s against `node:crypto`'s ~352 MiB/s (32 MiB, Node 24, one run) — about
 * 3.8x slower, which is the cost of touching no platform API. If hashing large content ever shows up as a
 * bottleneck on Node, a caller can select `node:crypto` behind a platform check; the digest is the
 * same either way, so no stored reference changes.
 */

import { MisuseError } from '../common/errors.js';

/** Round constants: the first 32 bits of the fractional parts of the cube roots of the first 64 primes. */
const K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Initial hash value: the first 32 bits of the fractional parts of the square roots of the first 8 primes. */
const H0 = new Uint32Array([
	0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const BLOCK_BYTES = 64;

/** Bytes per 2^32 bits — a byte count divided by this gives the high word of the 64-bit bit length. */
const BYTES_PER_LENGTH_HIGH = 0x20000000;

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

/**
 * Accumulates bytes and produces their SHA-256 digest.
 *
 * Single use: `digest()` appends the padding and length to the internal state, spending the
 * object. A later `update` or `digest` throws `MisuseError` rather than returning a wrong answer.
 *
 * `update` consumes the bytes it is given before returning — nothing holds a reference to the
 * argument past the call — so a caller may refill or reuse the chunk immediately.
 */
export class Sha256 {
	private readonly state = new Uint32Array(H0);
	/** Partial block carried between `update` calls, so chunk boundaries do not affect the digest. */
	private readonly block = new Uint8Array(BLOCK_BYTES);
	/** Message schedule, reused across blocks to keep working memory constant. */
	private readonly schedule = new Uint32Array(64);
	private blockLength = 0;
	private byteCount = 0;
	private spent = false;

	/** Adds `chunk` to the message. Chunks may be any size, including empty. */
	update(chunk: Uint8Array): void {
		if (this.spent) {
			throw new MisuseError('Sha256 is single use: update() after digest()');
		}
		this.byteCount += chunk.length;
		let offset = 0;

		if (this.blockLength > 0) {
			const take = Math.min(BLOCK_BYTES - this.blockLength, chunk.length);
			this.block.set(chunk.subarray(0, take), this.blockLength);
			this.blockLength += take;
			offset = take;
			if (this.blockLength === BLOCK_BYTES) {
				this.compress(this.block, 0);
				this.blockLength = 0;
			}
		}

		while (offset + BLOCK_BYTES <= chunk.length) {
			this.compress(chunk, offset);
			offset += BLOCK_BYTES;
		}

		// Writing at 0 is safe: either the block was empty on entry, or the branch above filled and
		// compressed it, and the loop leaves fewer than BLOCK_BYTES bytes behind either way.
		if (offset < chunk.length) {
			this.block.set(chunk.subarray(offset), 0);
			this.blockLength = chunk.length - offset;
		}
	}

	/** The 32-byte digest of everything added. Calling `update` or `digest` again throws. */
	digest(): Uint8Array {
		if (this.spent) {
			throw new MisuseError('Sha256 is single use: digest() called twice');
		}
		this.spent = true;

		// Pad with 0x80, then zeros, so that the length field lands in the final 8 bytes of a block.
		this.block[this.blockLength++] = 0x80;
		if (this.blockLength > BLOCK_BYTES - 8) {
			this.block.fill(0, this.blockLength);
			this.compress(this.block, 0);
			this.blockLength = 0;
		}
		this.block.fill(0, this.blockLength, BLOCK_BYTES - 8);

		// 64-bit big-endian bit length. The high word is derived from the byte count rather than
		// assumed zero: a persistent store can hold content past 2^29 bytes.
		const view = new DataView(this.block.buffer, this.block.byteOffset, this.block.byteLength);
		view.setUint32(BLOCK_BYTES - 8, Math.floor(this.byteCount / BYTES_PER_LENGTH_HIGH), false);
		view.setUint32(BLOCK_BYTES - 4, ((this.byteCount % BYTES_PER_LENGTH_HIGH) * 8) >>> 0, false);
		this.compress(this.block, 0);

		const out = new Uint8Array(32);
		const outView = new DataView(out.buffer);
		for (let i = 0; i < 8; i++) {
			outView.setUint32(i * 4, this.state[i], false);
		}
		return out;
	}

	/** Mixes one 64-byte block of `data`, starting at `offset`, into the running state. */
	private compress(data: Uint8Array, offset: number): void {
		const w = this.schedule;
		for (let i = 0; i < 16; i++) {
			const j = offset + i * 4;
			w[i] = ((data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3]) >>> 0;
		}
		for (let i = 16; i < 64; i++) {
			const x = w[i - 15];
			const y = w[i - 2];
			const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
			const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}

		let a = this.state[0];
		let b = this.state[1];
		let c = this.state[2];
		let d = this.state[3];
		let e = this.state[4];
		let f = this.state[5];
		let g = this.state[6];
		let h = this.state[7];

		for (let i = 0; i < 64; i++) {
			const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
			const ch = (e & f) ^ (~e & g);
			const t1 = (h + s1 + ch + K[i] + w[i]) >>> 0;
			const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const t2 = (s0 + maj) >>> 0;

			h = g;
			g = f;
			f = e;
			e = (d + t1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) >>> 0;
		}

		this.state[0] = (this.state[0] + a) >>> 0;
		this.state[1] = (this.state[1] + b) >>> 0;
		this.state[2] = (this.state[2] + c) >>> 0;
		this.state[3] = (this.state[3] + d) >>> 0;
		this.state[4] = (this.state[4] + e) >>> 0;
		this.state[5] = (this.state[5] + f) >>> 0;
		this.state[6] = (this.state[6] + g) >>> 0;
		this.state[7] = (this.state[7] + h) >>> 0;
	}
}

/** The SHA-256 digest of `bytes`, for a caller that already holds all of them. */
export function sha256(bytes: Uint8Array): Uint8Array {
	const hasher = new Sha256();
	hasher.update(bytes);
	return hasher.digest();
}
