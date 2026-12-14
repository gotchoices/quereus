import { expect } from 'chai';
import { MisuseError } from '../../src/common/errors.js';
import { Sha256, sha256 } from '../../src/util/sha256.js';

const bytesOf = (text: string): Uint8Array => {
	const out = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i++) {
		out[i] = text.charCodeAt(i) & 0xff;
	}
	return out;
};

const hex = (bytes: Uint8Array): string =>
	Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

describe('SHA-256', () => {
	describe('published vectors', () => {
		const vectors: Array<[label: string, message: string, expected: string]> = [
			['the empty message', '', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
			['"abc"', 'abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
			[
				'the 448-bit message',
				'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
				'248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
			],
			[
				'one million "a"',
				'a'.repeat(1_000_000),
				'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
			],
		];

		for (const [label, message, expected] of vectors) {
			it(`matches FIPS 180-4 for ${label}`, () => {
				expect(hex(sha256(bytesOf(message)))).to.equal(expected);
			});
		}
	});

	describe('chunk boundaries', () => {
		// A few hundred bytes, so the chunkings below cross both the 64-byte block boundary and 128.
		const message = bytesOf('The quick brown fox jumps over the lazy dog. '.repeat(8));
		const expected = hex(sha256(message));

		const digestOfChunks = (chunks: Uint8Array[]): string => {
			const hasher = new Sha256();
			for (const chunk of chunks) {
				hasher.update(chunk);
			}
			return hex(hasher.digest());
		};

		const split = (size: number): Uint8Array[] => {
			const chunks: Uint8Array[] = [];
			for (let i = 0; i < message.length; i += size) {
				chunks.push(message.subarray(i, Math.min(i + size, message.length)));
			}
			return chunks;
		};

		it('is unaffected by chunk size', () => {
			for (const size of [1, 63, 64, 65, 100]) {
				expect(digestOfChunks(split(size)), `chunk size ${size}`).to.equal(expected);
			}
			expect(digestOfChunks([message])).to.equal(expected);
		});

		it('ignores empty chunks', () => {
			expect(
				digestOfChunks([new Uint8Array(0), message, new Uint8Array(0)]),
			).to.equal(expected);
		});

		it('reads chunks through their own view offsets', () => {
			// Every chunk is a window into one backing buffer with a non-zero byteOffset, which a
			// reader that indexed the underlying ArrayBuffer instead would get wrong.
			const backing = new Uint8Array(message.length + 10);
			backing.set(message, 7);
			const whole = backing.subarray(7, 7 + message.length);
			const chunks: Uint8Array[] = [];
			for (let i = 0; i < whole.length; i += 70) {
				chunks.push(whole.subarray(i, Math.min(i + 70, whole.length)));
			}
			expect(digestOfChunks(chunks)).to.equal(expected);
			expect(hex(sha256(whole))).to.equal(expected);
		});
	});

	describe('single use', () => {
		it('refuses update() after digest()', () => {
			const hasher = new Sha256();
			hasher.update(bytesOf('abc'));
			hasher.digest();
			expect(() => hasher.update(bytesOf('abc'))).to.throw(MisuseError, /single use/);
		});

		it('refuses a second digest()', () => {
			const hasher = new Sha256();
			hasher.update(bytesOf('abc'));
			hasher.digest();
			expect(() => hasher.digest()).to.throw(MisuseError, /single use/);
		});
	});
});
