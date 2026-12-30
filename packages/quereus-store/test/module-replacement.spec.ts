/**
 * `Database.registerModule` over a name in use: a host that lost its connection to a store
 * registers a new module instance over the same bytes and goes on. Every table, prepared
 * statement and materialized view that already exists has to follow the new instance.
 *
 * What was written is checked through a second `Database` that rehydrates the catalog from
 * the same bytes. The writing database reads its own staged rows back, so it cannot tell a
 * stored row from one that never left the isolation wrapper.
 */

import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import { Database } from '@quereus/quereus';
import type { IsolationModule } from '@quereus/isolation';
import { StoreModule, createIsolatedStoreModule, type KVStoreProvider } from '../src/index.js';
import { createInMemoryProvider } from '../src/testing/index.js';

/** A host's connection to the shared bytes: `closeAll` ends the connection, not the bytes. */
function openHandle(shared: KVStoreProvider): KVStoreProvider {
	let closed = false;
	const guard = <T extends object>(target: T): T => new Proxy(target, {
		get(object, property) {
			const member: unknown = Reflect.get(object, property);
			if (typeof member !== 'function') return member;
			return (...args: unknown[]): unknown => {
				if (closed) throw new Error('store handle is closed');
				return Reflect.apply(member, object, args);
			};
		},
	});
	const provider = guard(shared);
	return {
		...provider,
		getStore: async (schemaName, tableName) => guard(await provider.getStore(schemaName, tableName)),
		getIndexStore: async (schemaName, tableName, indexName) => guard(await provider.getIndexStore(schemaName, tableName, indexName)),
		getStatsStore: async (schemaName, tableName) => guard(await provider.getStatsStore(schemaName, tableName)),
		getCatalogStore: async () => guard(await provider.getCatalogStore()),
		closeAll: async () => { closed = true; },
	};
}

const variants: Array<[name: string, build: (provider: KVStoreProvider) => StoreModule | IsolationModule]> = [
	['bare store', provider => new StoreModule(provider)],
	['isolated store', provider => createIsolatedStoreModule({ provider })],
];

for (const [name, build] of variants) {
	describe(`Replacing a registered module: ${name}`, () => {
		let shared: KVStoreProvider;
		let handle: KVStoreProvider;
		let db: Database;

		beforeEach(async () => {
			shared = createInMemoryProvider();
			handle = openHandle(shared);
			db = new Database();
			db.registerModule('store', build(handle));
			await db.exec('create table t (id integer primary key, g text, v integer) using store');
			await db.exec(`insert into t values (1, 'a', 10), (2, 'a', 20)`);
		});

		afterEach(async () => {
			await db.close();
			await shared.closeAll();
		});

		/** Drops the connection to the store and registers a new instance over the same bytes. */
		async function reconnect(): Promise<void> {
			await handle.closeAll();
			handle = openHandle(shared);
			db.registerModule('store', build(handle));
		}

		const rows = async (sql: string, from = db): Promise<unknown[][]> => {
			const result: unknown[][] = [];
			for await (const row of from.eval(sql)) result.push(Object.values(row));
			return result;
		};

		/** The rows of `t` as another process would find them. */
		async function storedRows(): Promise<unknown[][]> {
			const reader = new Database();
			const module = new StoreModule(openHandle(shared));
			reader.registerModule('store', module);
			const { errors } = await module.rehydrateCatalog(reader);
			expect(errors).to.deep.equal([]);
			const found = await rows('select * from t order by id', reader);
			await reader.close();
			return found;
		}

		it('stores later writes and keeps materialized views maintained', async () => {
			await db.exec('create materialized view p using store as select id, v from t');
			await db.exec('create materialized view agg as select g, min(v) as lo, count(*) as n from t group by g');
			await reconnect();

			await db.exec(`insert into t values (3, 'a', 30)`);
			await db.exec('delete from t where id = 1');

			expect(await rows('select * from p order by id')).to.deep.equal([[2, 20], [3, 30]]);
			expect(await rows('select * from agg')).to.deep.equal([['a', 20, 2]]);
			expect(await storedRows()).to.deep.equal([[2, 'a', 20], [3, 'a', 30]]);
		});

		it('runs a statement prepared before, and later DDL', async () => {
			const prepared = db.prepare('select v from t where id = 2');
			expect(await prepared.get()).to.deep.equal({ v: 20 });
			await reconnect();

			expect(await prepared.get()).to.deep.equal({ v: 20 });
			await prepared.finalize();
			await db.exec('alter table t add column note text null');
			await db.exec('create index t_v on t (v)');
			await db.exec(`insert into t values (3, 'b', 30, 'new')`);
			expect(await rows('select id from t where v = 30')).to.deep.equal([[3]]);
			expect(await storedRows()).to.deep.equal([[1, 'a', 10, null], [2, 'a', 20, null], [3, 'b', 30, 'new']]);
		});

		it('runs a statement prepared before that is answered from a view of the module', async () => {
			await db.exec('create table m (id integer primary key, g text, v integer)');
			await db.exec(`insert into m values ${Array.from({ length: 50 }, (_, i) => `(${i}, 'a', ${i})`).join(', ')}`);
			await db.exec('create materialized view agg using store as select g, min(v) as lo, count(*) as n from m group by g');
			const sql = 'select g, min(v) as lo, count(*) as n from m group by g';
			expect(JSON.stringify(await rows(`select detail from query_plan('${sql}')`)), 'reads the view').to.contain('main.agg');
			const prepared = db.prepare(sql);
			await prepared.get();
			await reconnect();

			expect(await prepared.get()).to.deep.equal({ g: 'a', lo: 0, n: 50 });
			await prepared.finalize();
		});

		it('stores rows of a table created under a name another table had before', async () => {
			await db.exec('alter table t rename to u');
			await reconnect();
			await db.exec('create table t (id integer primary key) using store');
			await db.exec('insert into t values (9)');
			expect(await storedRows()).to.deep.equal([[9]]);
		});

		it('refuses to commit a transaction that wrote the table before', async () => {
			await db.exec('begin');
			await db.exec(`insert into t values (3, 'b', 30)`);
			await reconnect();
			await db.exec(`insert into t values (4, 'b', 40)`);

			let failure: unknown;
			await db.exec('commit').catch((e: unknown) => { failure = e; });
			expect(String(failure)).to.match(/module 'store' was replaced/);
			expect(await storedRows()).to.deep.equal([[1, 'a', 10], [2, 'a', 20]]);

			await db.exec(`insert into t values (5, 'b', 50)`);
			expect(await storedRows()).to.deep.equal([[1, 'a', 10], [2, 'a', 20], [5, 'b', 50]]);
		});

		// The bare store writes the pending rows out when it renames, so nothing is left to lose.
		if (name === 'isolated store') {
			it('refuses to commit a transaction that wrote the table before renaming it', async () => {
				await db.exec('begin');
				await db.exec(`insert into t values (3, 'b', 30)`);
				await db.exec('alter table t rename to u');
				// The old store stays open: it could still save its half of the transaction.
				db.registerModule('store', build(openHandle(shared)));

				let failure: unknown;
				await db.exec('commit').catch((e: unknown) => { failure = e; });
				expect(String(failure)).to.match(/module 'store' was replaced/);
				expect(await rows('select id from u')).to.deep.equal([[1], [2]]);
			});
		}

		it('commits a transaction that only read the table before', async () => {
			await db.exec('create table m (id integer primary key)');
			await db.exec('begin');
			await db.exec('insert into m values (1)');
			expect(await rows('select count(*) from t')).to.deep.equal([[2]]);
			await reconnect();
			await db.exec(`insert into t values (3, 'b', 30)`);
			await db.exec('commit');

			expect(await rows('select id from m')).to.deep.equal([[1]]);
			expect(await storedRows()).to.deep.equal([[1, 'a', 10], [2, 'a', 20], [3, 'b', 30]]);
		});
	});
}
