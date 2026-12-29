/**
 * Two browser tabs on one IndexedDB database: neither may build on rows the other has replaced.
 *
 * A "tab" here is a `Database` with an `IndexedDBProvider` of its own, and so read caches of its
 * own, over one `fake-indexeddb`. The tabs share the connection manager, which real tabs do not.
 *
 * Most cases run on {@link HeldChannel}, a stand-in for the platform's `BroadcastChannel` that
 * delivers only when told to. Messages left undelivered are the hard case for a writing tab: it
 * has to be right without them.
 */

import { expect } from 'chai';
import 'fake-indexeddb/auto';
import { Database, asyncIterableToArray, type SqlValue } from '@quereus/quereus';
import { CachedKVStore, StoreModule, createIsolatedStoreModule } from '@quereus/store';
import { IndexedDBProvider } from '../src/provider.js';
import { IndexedDBManager } from '../src/manager.js';

const DB_NAME = 'test-cross-tab-cache-db';

/** A `BroadcastChannel` whose messages wait for {@link HeldChannel.deliverAll}. */
class HeldChannel {
	static open = new Set<HeldChannel>();
	static held: Array<{ from: HeldChannel; data: unknown }> = [];

	onmessage: ((event: { data: unknown }) => void) | null = null;

	constructor(readonly name: string) {
		HeldChannel.open.add(this);
	}

	postMessage(data: unknown): void {
		HeldChannel.held.push({ from: this, data: structuredClone(data) });
	}

	close(): void {
		HeldChannel.open.delete(this);
	}

	static deliverAll(): void {
		for (const { from, data } of HeldChannel.held.splice(0)) {
			for (const channel of HeldChannel.open) {
				if (channel !== from && channel.name === from.name) channel.onmessage?.({ data });
			}
		}
	}

	/** The store names reported since the last call, in order. */
	static takeReported(): string[] {
		return HeldChannel.held.splice(0).flatMap(({ data }) => (data as { storeNames: string[] }).storeNames);
	}
}

interface Tab {
	db: Database;
	provider: IndexedDBProvider;
}

describe('IndexedDB read caches across tabs', () => {
	const platformChannel = globalThis.BroadcastChannel;
	let tabs: Tab[] = [];

	function useChannel(channel: unknown): void {
		(globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = channel;
	}

	async function openTab(isolated = false): Promise<Tab> {
		const db = new Database();
		const provider = new IndexedDBProvider({ databaseName: DB_NAME });
		const module = isolated ? createIsolatedStoreModule({ provider }) : new StoreModule(provider);
		const store = module instanceof StoreModule ? module : module.underlying as StoreModule;
		db.registerModule('store', module);
		await store.rehydrateCatalog(db);
		const tab = { db, provider };
		tabs.push(tab);
		return tab;
	}

	/** The rows `sql` yields in `tab`, each as its values in column order. */
	async function rows(tab: Tab, sql: string): Promise<SqlValue[][]> {
		return (await asyncIterableToArray(tab.db.eval(sql))).map(row => Object.values(row));
	}

	async function rejection(work: Promise<unknown>): Promise<Error> {
		try {
			await work;
		} catch (e) {
			return e as Error;
		}
		throw new Error('expected the statement to fail');
	}

	beforeEach(() => {
		HeldChannel.open.clear();
		HeldChannel.held = [];
		useChannel(HeldChannel);
	});

	afterEach(async () => {
		// Not the modules' own `closeAll`: it writes to storage, and closing the first tab has
		// closed the manager they all share.
		for (const { db, provider } of tabs) {
			await db.close();
			await provider.closeAll();
		}
		tabs = [];
		useChannel(platformChannel);
		await IndexedDBManager.deleteDatabase(DB_NAME);
	});

	for (const isolated of [false, true]) {
		describe(isolated ? 'behind the isolation wrapper' : 'on the bare store module', () => {
			it('an update keeps what the other tab saved, before any message arrives', async () => {
				const a = await openTab(isolated);
				await a.db.exec('create table tasks (id integer primary key, a integer, b integer) using store');
				await a.db.exec('insert into tasks values (1, 0, 0)');
				const b = await openTab(isolated);
				await rows(b, 'select * from tasks where id = 1');

				await a.db.exec('update tasks set a = 1 where id = 1');
				await b.db.exec('update tasks set b = 1 where id = 1');

				expect(await rows(await openTab(isolated), 'select * from tasks')).to.deep.equal([[1, 1, 1]]);
			});

			it('an insert conflicts with a key the other tab has just used', async () => {
				const a = await openTab(isolated);
				await a.db.exec('create table tasks (id integer primary key, title text) using store');
				const b = await openTab(isolated);
				expect(await rows(b, 'select * from tasks where id = 1')).to.deep.equal([]);

				await a.db.exec(`insert into tasks values (1, 'from a')`);
				const error = await rejection(b.db.exec(`insert into tasks values (1, 'from b')`));

				expect(error.message).to.match(/unique constraint/i);
				expect(await rows(await openTab(isolated), 'select * from tasks')).to.deep.equal([[1, 'from a']]);
			});
		});
	}

	it('a tab that only reads sees the change once the message arrives, over the real BroadcastChannel', async () => {
		useChannel(platformChannel);
		const a = await openTab();
		await a.db.exec('create table tasks (id integer primary key, a integer) using store');
		await a.db.exec('insert into tasks values (1, 0)');
		const b = await openTab();
		const read = () => rows(b, 'select a from tasks where id = 1');
		expect(await read()).to.deep.equal([[0]]);

		await a.db.exec('update tasks set a = 1 where id = 1');

		const deadline = Date.now() + 5000;
		let seen = await read();
		while (seen[0][0] !== 1 && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 5));
			seen = await read();
		}
		expect(seen).to.deep.equal([[1]]);
	});

	it('a message drops the named store only', async () => {
		const { provider: a } = await openTab();
		const { provider: b } = await openTab();
		const key = new Uint8Array([1]);
		const value = (n: number) => new Uint8Array([n]);
		for (const table of ['t', 'u']) {
			await (await a.getStore('main', table)).put(key, value(1));
			await (await b.getStore('main', table)).get(key);
		}
		HeldChannel.takeReported();

		// Past a's handles, so that only what is posted by hand below tells b anything.
		for (const table of ['t', 'u']) {
			await ((await a.getStore('main', table)) as CachedKVStore).getUnderlying().put(key, value(2));
		}
		HeldChannel.held = HeldChannel.held.filter(({ data }) => (data as { storeNames: string[] }).storeNames[0] === 'main.t');
		HeldChannel.deliverAll();

		expect(await (await b.getStore('main', 't')).get(key), 'named').to.deep.equal(value(2));
		expect(await (await b.getStore('main', 'u')).get(key), 'not named').to.deep.equal(value(1));
	});

	describe('every way of writing is reported', () => {
		const KEY = new Uint8Array([1]);
		const VALUE = new Uint8Array([2]);

		it('writes through a store handle, whether or not this tab caches', async () => {
			for (const enabled of [true, false]) {
				const provider = new IndexedDBProvider({ databaseName: DB_NAME, cache: { enabled } });
				const store = await provider.getStore('main', 't');
				HeldChannel.takeReported();

				await store.put(KEY, VALUE);
				expect(HeldChannel.takeReported(), 'put').to.deep.equal(['main.t']);
				await store.delete(KEY);
				expect(HeldChannel.takeReported(), 'delete').to.deep.equal(['main.t']);
				const batch = store.batch();
				batch.put(KEY, VALUE);
				expect(HeldChannel.takeReported(), 'queued only').to.deep.equal([]);
				await batch.write();
				expect(HeldChannel.takeReported(), 'batch').to.deep.equal(['main.t']);

				await provider.closeAll();
			}
		});

		it('a transaction over several stores, but not one that is rolled back', async () => {
			const { db } = await openTab();
			await db.exec('create table t (id integer primary key, v integer) using store');
			await db.exec('create index ix on t (v)');
			await db.exec('create table u (id integer primary key) using store');
			HeldChannel.takeReported();

			await db.exec('begin; insert into t values (1, 1); insert into u values (1); rollback;');
			expect(HeldChannel.takeReported(), 'rolled back').to.deep.equal([]);
			await db.exec('begin; insert into t values (1, 1); insert into u values (1); commit;');
			expect(HeldChannel.takeReported(), 'committed').to.have.members(['main.t', 'main.t_idx_ix', 'main.u']);
		});

		it('dropping and renaming a store', async () => {
			const { db } = await openTab();
			await db.exec('create table t (id integer primary key, v integer) using store');
			await db.exec('create index ix on t (v)');
			await db.exec('insert into t values (1, 1)');
			HeldChannel.takeReported();

			await db.exec('alter table t rename to t2');
			expect(HeldChannel.takeReported(), 'rename').to.include.members(['main.t', 'main.t2', 'main.t_idx_ix', 'main.t2_idx_ix']);
			await db.exec('drop index ix');
			expect(HeldChannel.takeReported(), 'drop index').to.include('main.t2_idx_ix');
			await db.exec('drop table t2');
			expect(HeldChannel.takeReported(), 'drop table').to.include('main.t2');
		});
	});

	it('nothing is cached where there is no BroadcastChannel', async () => {
		useChannel(undefined);
		const { provider } = await openTab();
		expect(await provider.getStore('main', 't')).to.not.be.instanceOf(CachedKVStore);
		expect(await provider.getIndexStore('main', 't', 'ix')).to.not.be.instanceOf(CachedKVStore);
	});
});
