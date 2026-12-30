/**
 * A write transaction the browser aborts at commit, as it does when the storage quota is
 * used up: every request succeeds, then only `abort` fires. The write has to reject; it used
 * to wait for ever, and the commit kept the database locked.
 *
 * fake-indexeddb has no quota, so a wrapper around `db.transaction` calls `tx.abort()` once
 * the requests have succeeded. `tx.error` is null then, so the error seen here is the
 * fallback one, not a `QuotaExceededError`.
 */

import { expect } from 'chai';
import 'fake-indexeddb/auto';
import { Database, asyncIterableToArray } from '@quereus/quereus';
import { StoreModule } from '@quereus/store';
import { createIndexedDBProvider, type IndexedDBProvider } from '../src/provider.js';
import { IndexedDBManager } from '../src/manager.js';
import { IndexedDBStore, MultiStoreWriteBatch } from '../src/store.js';

const DB_NAME = 'test-write-abort-db';
const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);

/** A value the browser refuses: structured clone throws DataCloneError on a function. */
const UNCLONEABLE = (() => undefined) as unknown as Uint8Array;

/** Abort `tx` in the success event of the last request made on it. */
function abortAfterRequests(tx: IDBTransaction): void {
	let outstanding = 0;
	const watch = (request: IDBRequest): void => {
		outstanding++;
		request.addEventListener('success', () => { if (--outstanding === 0) tx.abort(); });
	};
	const objectStore = tx.objectStore.bind(tx);
	tx.objectStore = (name: string): IDBObjectStore => {
		const store = objectStore(name);
		const put = store.put.bind(store);
		const del = store.delete.bind(store);
		store.put = (value: unknown, key?: IDBValidKey) => { const r = put(value, key); watch(r); return r; };
		store.delete = (key: IDBValidKey | IDBKeyRange) => { const r = del(key); watch(r); return r; };
		return store;
	};
}

async function rejectionOf(work: Promise<unknown>): Promise<unknown> {
	try {
		await work;
	} catch (e) {
		return e;
	}
	throw new Error('expected a rejection');
}

describe('IndexedDB write transaction aborted at commit', function () {
	this.timeout(2000);

	let provider: IndexedDBProvider;
	let aborting = false;
	let restoreTransaction: () => void;

	beforeEach(async () => {
		provider = createIndexedDBProvider({ databaseName: DB_NAME });
		// The prototype, because the manager replaces its connection on every version upgrade.
		const proto = Object.getPrototypeOf(await provider.getManager().ensureOpen()) as IDBDatabase;
		const original = proto.transaction;
		proto.transaction = function (this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>): IDBTransaction {
			const tx = original.apply(this, args);
			if (aborting && tx.mode === 'readwrite') abortAfterRequests(tx);
			return tx;
		};
		restoreTransaction = () => { proto.transaction = original; };
	});

	afterEach(async () => {
		aborting = false;
		restoreTransaction();
		await provider.closeAll();
		IndexedDBManager.resetInstance(DB_NAME);
		await new Promise<void>((resolve, reject) => {
			const request = indexedDB.deleteDatabase(DB_NAME);
			request.onsuccess = () => resolve();
			request.onerror = () => reject(request.error);
		});
	});

	describe('store writers', () => {
		let a: IndexedDBStore;
		let b: IndexedDBStore;

		beforeEach(async () => {
			a = await IndexedDBStore.openForTable(DB_NAME, 'a');
			b = await IndexedDBStore.openForTable(DB_NAME, 'b');
			await a.put(bytes(1), bytes(10));
			await b.put(bytes(1), bytes(10));
		});

		const expectUnchanged = async (): Promise<void> => {
			for (const store of [a, b]) {
				const entries = await asyncIterableToArray(store.iterate());
				expect(entries.map(e => [...e.key, ...e.value])).to.deep.equal([[1, 10]]);
			}
		};

		const multiBatch = (secondValue: Uint8Array): MultiStoreWriteBatch => {
			const batch = new MultiStoreWriteBatch(provider.getManager());
			batch.putToStore('a', bytes(2), bytes(20));
			batch.putToStore('b', bytes(2), secondValue);
			return batch;
		};

		const singleBatch = (secondValue: Uint8Array) => {
			const batch = a.batch();
			batch.put(bytes(2), bytes(20));
			batch.put(bytes(3), secondValue);
			return batch;
		};

		const writers: Record<string, () => Promise<void>> = {
			'put': () => a.put(bytes(1), bytes(99)),
			'delete': () => a.delete(bytes(1)),
			'the single-store batch': () => singleBatch(bytes(30)).write(),
			'the multi-store batch': () => multiBatch(bytes(30)).write(),
		};
		for (const [name, write] of Object.entries(writers)) {
			it(`${name} rejects with an Error and stores nothing`, async () => {
				aborting = true;
				expect(await rejectionOf(write())).to.be.instanceOf(Error);
				aborting = false;
				await expectUnchanged();
			});
		}

		for (const [name, make] of Object.entries({ 'single-store': singleBatch, 'multi-store': multiBatch })) {
			it(`a ${name} batch whose second operation throws stores nothing`, async () => {
				const error = await rejectionOf(make(UNCLONEABLE).write());
				expect(error).to.have.property('name', 'DataCloneError');
				await expectUnchanged();
			});
		}
	});

	it('fails the insert, rolls it back, and leaves the database usable', async () => {
		const db = new Database();
		const mod = new StoreModule(provider);
		db.registerModule('store', mod);
		const ids = async () => (await asyncIterableToArray(db.eval('select id from t order by id'))).map(r => r.id);
		try {
			await db.exec('create table t (id integer primary key, b text) using store');
			await db.exec(`insert into t values (1, 'ok')`);

			aborting = true;
			const error = await rejectionOf(db.exec(`insert into t values (2, 'x')`));
			aborting = false;

			expect(error).to.be.instanceOf(Error);
			expect(await ids()).to.deep.equal([1]);
			await db.exec(`insert into t values (3, 'y')`);
			expect(await ids()).to.deep.equal([1, 3]);
		} finally {
			aborting = false;
			await db.close();
			await mod.closeAll();
		}
	});
});
