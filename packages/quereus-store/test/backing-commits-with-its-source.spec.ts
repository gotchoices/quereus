/**
 * A source write and the maintained-table rows derived from it reach storage in ONE
 * coordinator commit (docs/mv-backing-host.md § Cross-module atomicity).
 *
 * The store's coordinator is module-wide, so the backing host's maintenance ops ride
 * whichever store commit runs first. The source rows, staged in the isolation wrapper's
 * overlay, only reach the coordinator when the wrapper's covering connection flushes. If an
 * ordinary store connection — here the backing connection — committed first, the backing
 * rows landed in a coordinator commit of their own and the flush opened a second one: a
 * crash between them leaves the backing ahead of its source on disk. The engine commits
 * covering connections first, so the flush carries the overlay rows and the queued backing
 * ops together.
 */

import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import { Database } from '@quereus/quereus';
import { createIsolatedStoreModule, type StoreModule, type KVStoreProvider } from '../src/index.js';
import { type CountingKVStore, createCountingProvider } from '../src/testing/kv-counting-store.js';

describe('a maintained table commits with its source', () => {
	let db: Database;
	let provider: KVStoreProvider;
	let stores: Map<string, CountingKVStore>;
	let storeModule: StoreModule;

	beforeEach(() => {
		stores = new Map();
		provider = createCountingProvider(stores);
		const wrapper = createIsolatedStoreModule({ provider });
		storeModule = wrapper.underlying as StoreModule;
		db = new Database();
		db.registerModule('store', wrapper);
	});

	afterEach(async () => {
		await db.close();
		await provider.closeAll();
	});

	/** Wraps the module coordinator's `commit` to record, per call, which data stores it wrote. */
	function recordCoordinatorCommits(): string[][] {
		const commits: string[][] = [];
		const coordinator = storeModule.getCoordinator();
		const commit = coordinator.commit.bind(coordinator);
		coordinator.commit = async () => {
			const before = new Map([...stores].map(([name, store]) => [name, store.batchWriteCalls]));
			await commit();
			commits.push([...stores]
				.filter(([name, store]) => store.batchWriteCalls !== (before.get(name) ?? 0))
				.map(([name]) => name)
				.sort());
		};
		return commits;
	}

	it('writes the source rows and the derived rows in the same coordinator commit', async () => {
		await db.exec('create table src (id integer primary key, v text) using store');
		await db.exec('create table mt (id integer primary key, v text) using store maintained as select id, v from src');

		const commits = recordCoordinatorCommits();
		await db.exec("insert into src values (1, 'a')");

		expect(commits.filter(written => written.length > 0)).to.deep.equal([['main.mt', 'main.src']]);
		const mt: unknown[] = [];
		for await (const row of db.eval('select id, v from mt')) mt.push(row);
		expect(mt).to.deep.equal([{ id: 1, v: 'a' }]);
	});
});
