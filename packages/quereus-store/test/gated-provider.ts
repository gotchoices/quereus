/**
 * An in-memory provider for specs that stop a session in the middle of its writes: the data outlives
 * the module, and a gate decides about every durable write before it happens.
 *
 * Not a `*.spec.ts`, so Mocha's glob does not pick it up as a suite.
 */

import { InMemoryKVStore, type AtomicBatch, type KVStoreProvider, type WriteBatch } from '../src/index.js';
import { DelegatingKVStore } from '../src/testing/kv-delegating-store.js';

/** What survives a session: each store's entries by store name. */
export type Disk = Map<string, InMemoryKVStore>;

/** Asked before each durable write: false loses the write, a throw fails it. */
export type WriteGate = () => boolean | Promise<boolean>;

class GatedKVStore extends DelegatingKVStore {
	constructor(readonly durable: InMemoryKVStore, private readonly gate: WriteGate) {
		super(durable);
	}

	async put(key: Uint8Array, value: Uint8Array): Promise<void> {
		if (await this.gate()) await this.durable.put(key, value);
	}

	async delete(key: Uint8Array): Promise<void> {
		if (await this.gate()) await this.durable.delete(key);
	}

	batch(): WriteBatch {
		const batch = this.durable.batch();
		return {
			put: (key, value) => batch.put(key, value),
			delete: key => batch.delete(key),
			write: async () => { if (await this.gate()) await batch.write(); },
			clear: () => batch.clear(),
		};
	}

	/** Closing an `InMemoryKVStore` erases it; closing a handle must not. */
	async close(): Promise<void> {}
}

function gatedAtomicBatch(gate: WriteGate): AtomicBatch {
	let ops: (() => Promise<void>)[] = [];
	const durable = (store: unknown): InMemoryKVStore => (store as GatedKVStore).durable;
	return {
		put(store, key, value) { ops.push(() => durable(store).put(key, value)); },
		delete(store, key) { ops.push(() => durable(store).delete(key)); },
		async write() {
			if (await gate()) for (const op of ops) await op();
		},
		clear() { ops = []; },
	};
}

/** A provider over `disk` whose every durable write asks `gate` first. */
export function gatedProvider(disk: Disk, gate: WriteGate, atomic: boolean): KVStoreProvider {
	const handles = new Map<string, GatedKVStore>();
	const open = async (name: string): Promise<GatedKVStore> => {
		if (!disk.has(name)) disk.set(name, new InMemoryKVStore());
		if (!handles.has(name)) handles.set(name, new GatedKVStore(disk.get(name)!, gate));
		return handles.get(name)!;
	};
	const remove = (name: string): void => {
		disk.delete(name);
		handles.delete(name);
	};
	return {
		getStore: (schema, table) => open(`${schema}.${table}`),
		getIndexStore: (schema, table, index) => open(`${schema}.${table}_idx_${index}`),
		getStatsStore: () => open('__stats__'),
		getCatalogStore: () => open('__catalog__'),
		async closeStore() {},
		async closeIndexStore() {},
		async closeAll() {},
		async deleteIndexStore(schema, table, index) {
			if (await gate()) remove(`${schema}.${table}_idx_${index}`);
		},
		async deleteTableStores(schema, table, indexes) {
			for (const name of [`${schema}.${table}`, ...indexes.map(index => `${schema}.${table}_idx_${index}`)]) {
				if (await gate()) remove(name);
			}
		},
		...(atomic ? { beginAtomicBatch: () => gatedAtomicBatch(gate) } : {}),
	};
}

/** A copy of `disk` that later writes to it do not reach. */
export function copyOf(disk: Disk): Promise<Disk> {
	return Promise.all([...disk].map(async ([name, store]): Promise<[string, InMemoryKVStore]> => {
		const copy = new InMemoryKVStore();
		for await (const { key, value } of store.iterate()) await copy.put(key, value);
		return [name, copy];
	})).then(stores => new Map(stores));
}
