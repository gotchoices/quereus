/**
 * Store-addressed write targets: where a write that may span several stores (a row's data
 * store plus each of its secondary-index stores) lands.
 *
 * Index maintenance is computed once (`StoreTableConstraints.updateSecondaryIndexes`) and
 * written through whichever target the caller holds — the transaction coordinator, the
 * stores directly, or a batch — so every write path keeps index stores byte-identical to
 * what DML writes.
 */

import type { AtomicBatch, KVStore, WriteBatch } from './kv-store.js';

/**
 * Where index-maintenance writes go. {@link AtomicBatch} conforms, as do the transaction
 * coordinator's `indexSink`, {@link DIRECT_INDEX_SINK} and {@link PerStoreBatch}.
 */
export interface IndexWriteSink {
	put(store: KVStore, key: Uint8Array, value: Uint8Array): void | Promise<void>;
	delete(store: KVStore, key: Uint8Array): void | Promise<void>;
}

/** Writes straight to each store, committed at once: DML outside a transaction, and external writes. */
export const DIRECT_INDEX_SINK: IndexWriteSink = {
	put: (store, key, value) => store.put(key, value),
	delete: (store, key) => store.delete(key),
};

/**
 * One {@link WriteBatch} per store, written one store after another in the order each store
 * was first touched — the stand-in for {@link AtomicBatch} when the provider has no shared
 * commit domain. Each store's batch is atomic; the set is not, so a crash part-way through
 * `write()` leaves the later stores behind the earlier ones.
 */
export class PerStoreBatch implements AtomicBatch {
	private readonly batches = new Map<KVStore, WriteBatch>();

	put(store: KVStore, key: Uint8Array, value: Uint8Array): void {
		this.batchFor(store).put(key, value);
	}

	delete(store: KVStore, key: Uint8Array): void {
		this.batchFor(store).delete(key);
	}

	async write(): Promise<void> {
		for (const batch of this.batches.values()) {
			await batch.write();
		}
	}

	clear(): void {
		for (const batch of this.batches.values()) {
			batch.clear();
		}
	}

	private batchFor(store: KVStore): WriteBatch {
		let batch = this.batches.get(store);
		if (!batch) {
			batch = store.batch();
			this.batches.set(store, batch);
		}
		return batch;
	}
}
