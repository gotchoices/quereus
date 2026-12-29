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
import { Database, asyncIterableToArray } from '@quereus/quereus';
import { createIsolatedStoreModule, StoreModule, type KVStoreProvider } from '../src/index.js';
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

/**
 * Most schema changes, and the fill of a view, commit the coordinator in the middle of the
 * transaction. The view's rows are in it, so the source rows have to be too: left staged, they
 * could still roll back and leave the view ahead of its source for good.
 *
 * Every read of `src` here names a column `mv` does not have. The optimizer answers the others
 * from the view, which would compare the view with itself.
 */
describe('a schema change that commits early', () => {
	const COMPOSITIONS = [
		{ name: 'behind the isolation wrapper', wrapped: true },
		{ name: 'on a bare store', wrapped: false },
	] as const;

	let provider: KVStoreProvider;
	let stores: Map<string, CountingKVStore>;
	let opened: Database[];

	beforeEach(() => {
		stores = new Map();
		// Closing the module must not erase the data, or nothing could be reopened.
		provider = { ...createCountingProvider(stores), closeAll: async () => { /* kept */ } };
		opened = [];
	});

	afterEach(async () => {
		for (const db of opened) await db.close();
	});

	function open(wrapped: boolean): { db: Database; store: StoreModule } {
		const wrapper = wrapped ? createIsolatedStoreModule({ provider }) : undefined;
		const store = wrapper ? wrapper.underlying as StoreModule : new StoreModule(provider);
		const db = new Database();
		db.registerModule('store', wrapper ?? store);
		opened.push(db);
		return { db, store };
	}

	const rows = (db: Database, sql: string) => asyncIterableToArray(db.eval(sql));

	async function expectError(db: Database, sql: string, pattern: RegExp): Promise<void> {
		let message = 'no error';
		try {
			await db.exec(sql);
		} catch (e) {
			message = String(e);
		}
		expect(message).to.match(pattern);
	}

	/** `src` with two rows, `mv` over it, and `other`, a table that has nothing to do with either. */
	async function seed(db: Database): Promise<void> {
		await db.exec('create table src (id integer primary key, g integer, v integer) using store');
		await db.exec('create table other (id integer primary key) using store');
		await db.exec('insert into src values (1, 1, 10), (2, 1, 20)');
		await db.exec('create materialized view mv using store as select g, sum(v) as total, count(*) as n from src group by g');
	}

	it('makes the source rows durable with the view rows, so a rollback leaves both', async () => {
		const { db, store } = open(true);
		await seed(db);

		await db.exec('begin');
		await db.exec('insert into src values (3, 1, 1000)');
		await db.exec('alter table other add column x integer null');
		await db.exec('rollback');

		const expectBoth = async (from: Database) => {
			expect(await rows(from, 'select id from src order by id')).to.deep.equal([{ id: 1 }, { id: 2 }, { id: 3 }]);
			expect(await rows(from, 'select g, total, n from mv')).to.deep.equal([{ g: 1, total: 1030, n: 3 }]);
		};
		await expectBoth(db);

		await store.closeAll();
		const reopened = open(true);
		await reopened.store.rehydrateCatalog(reopened.db);
		await expectBoth(reopened.db);
	});

	for (const { name, wrapped } of COMPOSITIONS) {
		it(`keeps an earlier savepoint usable for what is written afterwards, ${name}`, async () => {
			const { db } = open(wrapped);
			await seed(db);

			await db.exec('begin');
			await db.exec('savepoint before');
			await db.exec('insert into src values (3, 1, 1000)');
			await db.exec('alter table other add column x integer null');
			await db.exec('insert into src values (4, 1, 5000)');
			await db.exec('rollback to before');
			await db.exec('commit');

			expect(await rows(db, 'select id from src order by id')).to.deep.equal([{ id: 1 }, { id: 2 }, { id: 3 }]);
			expect(await rows(db, 'select g, total, n from mv')).to.deep.equal([{ g: 1, total: 1030, n: 3 }]);
		});
	}

	it('covers a view created over rows that are only staged', async () => {
		const { db, store } = open(true);
		await db.exec('create table src (id integer primary key, v integer) using store');

		await db.exec('begin');
		await db.exec('insert into src values (1, 10)');
		await db.exec('create materialized view mv using store as select id from src');
		await db.exec('rollback');

		expect(await rows(db, 'select id, v from src')).to.deep.equal([{ id: 1, v: 10 }]);
		expect(await rows(db, 'select id from mv')).to.deep.equal([{ id: 1 }]);
		expect(store.getCoordinator().isInTransaction(), 'transaction left open').to.equal(false);
	});

	it('keeps a staged deletion whose key the schema change folds into a staged row', async () => {
		const { db } = open(true);
		await db.exec('create table src (k text collate binary primary key, v integer) using store');
		await db.exec("insert into src values ('a', 1), ('b', 2)");
		await db.exec('create materialized view mv using store as select k from src');

		await db.exec('begin');
		await db.exec("delete from src where k = 'a'");
		await db.exec("insert into src values ('A', 5)");
		await db.exec('alter table src alter column k set collate nocase');
		await db.exec('commit');

		expect(await rows(db, 'select k, v from src order by k')).to.deep.equal([{ k: 'A', v: 5 }, { k: 'b', v: 2 }]);
		expect(await rows(db, 'select k from mv order by k')).to.deep.equal([{ k: 'A' }, { k: 'b' }]);
	});

	it('applies nothing when the staged rows cannot be written', async () => {
		const { db } = open(true);
		await seed(db);
		await db.exec('create table named (id integer primary key, w integer, constraint uq unique (w)) using store');
		await db.exec('insert into named values (1, 1)');

		await db.exec('begin');
		await db.exec('insert into src values (3, 1, 1000)');
		const srcStore = stores.get('main.src')!;
		const { getMany } = srcStore;
		srcStore.getMany = async () => { throw new Error('read failed'); };
		await expectError(db, 'alter table named drop constraint uq', /read failed/);
		srcStore.getMany = getMany;

		// Some of the rows may be with the store already, so the transaction can only be undone.
		await expectError(db, 'commit', /roll back this transaction/);
		if (!db.getAutocommit()) await db.exec('rollback');
		expect(await rows(db, 'select id from src order by id')).to.deep.equal([{ id: 1 }, { id: 2 }]);
		expect(await rows(db, 'select g, total, n from mv')).to.deep.equal([{ g: 1, total: 30, n: 2 }]);

		await expectError(db, 'insert into named values (2, 1)', /UNIQUE constraint failed/);
		await db.exec('alter table named drop constraint uq');
	});

	it('leaves nothing open for the next transaction when a rename removes the last connection', async () => {
		const { db, store } = open(false);
		await db.exec('create table t (id integer primary key) using store');

		await db.exec('begin');
		await db.exec('savepoint a');
		await db.exec('insert into t values (1)');
		await db.exec('alter table t rename to t2');
		await db.exec('commit');

		expect(store.getCoordinator().isInTransaction()).to.equal(false);
	});
});
