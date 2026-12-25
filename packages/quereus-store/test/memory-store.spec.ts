/**
 * Tests for InMemoryKVStore-SPECIFIC surface.
 *
 * The shared KVStore contract (get/put/delete/has, iteration & ordering, batch,
 * approximateCount, close, copy semantics) is exercised against this backend by
 * `kv-conformance.spec.ts`. This file keeps only what is NOT on the `KVStore`
 * interface — the `clear()` method and `size` getter unique to InMemoryKVStore — plus
 * the sorted key order it keeps between scans, which no other backend has.
 */

import { expect } from 'chai';
import type { IterateOptions } from '../src/common/kv-store.js';
import { InMemoryKVStore } from '../src/common/memory-store.js';

describe('InMemoryKVStore (backend-specific)', () => {
	let store: InMemoryKVStore;

	beforeEach(() => {
		store = new InMemoryKVStore();
	});

	afterEach(async () => {
		await store.close();
	});

	describe('clear / size', () => {
		it('clear removes all data', async () => {
			await store.put(new Uint8Array([1]), new Uint8Array([10]));
			await store.put(new Uint8Array([2]), new Uint8Array([20]));
			store.clear();
			expect(store.size).to.equal(0);
			expect(await store.has(new Uint8Array([1]))).to.be.false;
		});

		it('size reflects current entry count', async () => {
			expect(store.size).to.equal(0);
			await store.put(new Uint8Array([1]), new Uint8Array([10]));
			expect(store.size).to.equal(1);
			await store.put(new Uint8Array([2]), new Uint8Array([20]));
			expect(store.size).to.equal(2);
			await store.delete(new Uint8Array([1]));
			expect(store.size).to.equal(1);
		});
	});

	describe('key order kept between scans', () => {
		const put = (k: number) => store.put(new Uint8Array([k]), new Uint8Array([k]));
		const scan = async (options?: IterateOptions): Promise<number[]> => {
			const keys: number[] = [];
			for await (const { key } of store.iterate(options)) keys.push(key[0]);
			return keys;
		};

		it('follows every kind of write made after a scan', async () => {
			await put(3);
			await put(1);
			expect(await scan()).to.deep.equal([1, 3]);

			await put(2);
			expect(await scan(), 'put of a new key').to.deep.equal([1, 2, 3]);

			await store.delete(new Uint8Array([1]));
			expect(await scan(), 'delete').to.deep.equal([2, 3]);

			const batch = store.batch();
			batch.put(new Uint8Array([0]), new Uint8Array([0]));
			batch.delete(new Uint8Array([3]));
			await batch.write();
			expect(await scan(), 'batch').to.deep.equal([0, 2]);

			store.clear();
			expect(await scan(), 'clear').to.deep.equal([]);
			await put(5);
			expect(await scan(), 'put after clear').to.deep.equal([5]);
		});

		it('returns the new value of a key overwritten after a scan', async () => {
			await put(1);
			await scan();
			await store.put(new Uint8Array([1]), new Uint8Array([99]));
			for await (const { value } of store.iterate()) expect(value[0]).to.equal(99);
		});

		it('selects the same keys as a filter over the full scan, for every bound, direction and limit', async () => {
			const present = [2, 4, 6, 8];
			for (const k of present) await put(k);
			const bounds = [undefined, 1, 2, 3, 6, 8, 9];
			const bytes = (k: number | undefined) => k === undefined ? undefined : new Uint8Array([k]);

			for (const low of bounds) for (const high of bounds) for (const open of [false, true]) {
				const inRange = present.filter(k =>
					(low === undefined || (open ? k > low : k >= low)) &&
					(high === undefined || (open ? k < high : k <= high)));
				const range: IterateOptions = open ? { gt: bytes(low), lt: bytes(high) } : { gte: bytes(low), lte: bytes(high) };
				for (const reverse of [false, true]) for (const limit of [undefined, 0, 1, 2, 10]) {
					const ordered = reverse ? [...inRange].reverse() : inRange;
					expect(await scan({ ...range, reverse, limit }), JSON.stringify({ low, high, open, reverse, limit }))
						.to.deep.equal(limit === undefined ? ordered : ordered.slice(0, limit));
				}
			}
		});

		it('an open scan keeps the entries it started with', async () => {
			for (const k of [1, 2, 3]) await put(k);
			const seen: number[] = [];
			for await (const { key } of store.iterate()) {
				seen.push(key[0]);
				await store.delete(new Uint8Array([3]));
				await put(4);
			}
			expect(seen).to.deep.equal([1, 2, 3]);
			expect(await scan()).to.deep.equal([1, 2, 4]);
		});
	});
});
