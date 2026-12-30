import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import { Database, asyncIterableToArray } from '@quereus/quereus';
import {
	StoreModule,
	InMemoryKVStore,
	buildAssertionCatalogKey,
	type KVStoreProvider,
	type RehydrationResult,
} from '../src/index.js';

/**
 * Assertions of a store-backed database across close and reopen. The provider's stores outlive
 * the module's `closeAll`, as files on disk would.
 */
function createPersistentProvider(): KVStoreProvider {
	const stores = new Map<string, InMemoryKVStore>();
	const get = (key: string): InMemoryKVStore => {
		let store = stores.get(key);
		if (!store) stores.set(key, store = new InMemoryKVStore());
		return store;
	};
	return {
		async getStore(schemaName, tableName) { return get(`${schemaName}.${tableName}`); },
		async getIndexStore(schemaName, tableName, indexName) { return get(`${schemaName}.${tableName}_idx_${indexName}`); },
		async getStatsStore(schemaName, tableName) { return get(`${schemaName}.${tableName}.__stats__`); },
		async getCatalogStore() { return get('__catalog__'); },
		async closeStore() { },
		async closeIndexStore() { },
		async closeAll() { },
		async renameTableStores(schemaName, oldName, newName) {
			const store = stores.get(`${schemaName}.${oldName}`);
			if (!store) return;
			stores.delete(`${schemaName}.${oldName}`);
			stores.set(`${schemaName}.${newName}`, store);
		},
	};
}

describe('StoreModule assertion persistence', () => {
	let provider: KVStoreProvider;
	let current: { db: Database; mod: StoreModule } | undefined;

	beforeEach(() => { provider = createPersistentProvider(); });
	afterEach(close);

	async function close(): Promise<void> {
		const closing = current;
		current = undefined;
		await closing?.db.close();
		await closing?.mod.closeAll();
	}

	/** A new session that has not loaded the catalog. */
	function open(): Database {
		const db = new Database();
		const mod = new StoreModule(provider);
		db.registerModule('store', mod);
		current = { db, mod };
		return db;
	}

	/** End the session, if there is one, and load the catalog in a new one. */
	async function reopen(prepare?: (db: Database) => void): Promise<{ db: Database; result: RehydrationResult }> {
		await close();
		const db = open();
		prepare?.(db);
		return { db, result: await current!.mod.rehydrateCatalog(db) };
	}

	async function reopenClean(): Promise<Database> {
		const { db, result } = await reopen();
		expect(result.errors.map(({ error }) => error.message), 'clean rehydrate').to.deep.equal([]);
		return db;
	}

	async function rows(db: Database, sql: string): Promise<unknown[]> {
		return asyncIterableToArray(db.eval(sql));
	}

	async function failure(db: Database, sql: string): Promise<string> {
		try {
			await db.exec(sql);
		} catch (e) {
			return (e as Error).message;
		}
		return `no error from: ${sql}`;
	}

	async function storedAssertion(name: string, schemaName = 'main'): Promise<string | undefined> {
		const value = await (await provider.getCatalogStore()).get(buildAssertionCatalogKey(schemaName, name));
		return value && new TextDecoder().decode(value);
	}

	async function catalogText(): Promise<[string, string][]> {
		const decoder = new TextDecoder();
		const entries = await asyncIterableToArray((await provider.getCatalogStore()).iterate({ gte: new Uint8Array(0), lt: new Uint8Array([0xff]) }));
		return entries.map(({ key, value }) => [decoder.decode(key), decoder.decode(value)]);
	}

	const T = 'create table t (id integer primary key, x integer) using store';
	const A1 = 'create assertion a1 check (not exists (select 1 from t where x < 0))';

	it('is enforced after a reopen', async () => {
		await open().exec(`${T}; ${A1}`);

		const { db, result } = await reopen();
		expect(result.errors).to.deep.equal([]);
		expect(result.assertions).to.deep.equal(['main.a1']);
		expect(await failure(db, 'insert into t values (1, -1)')).to.match(/Integrity assertion failed: a1/);
		await db.exec('insert into t values (1, 1)');
		expect(await rows(db, 'select name, dependent_tables from assertion_info()')).to.have.lengthOf(1);
	});

	it('stays dropped', async () => {
		await open().exec(`${T}; ${A1}; drop assertion a1`);
		expect(await storedAssertion('a1')).to.be.undefined;

		const db = await reopenClean();
		await db.exec('insert into t values (1, -1)');
	});

	it('is saved with the names a rename gave its table and column', async () => {
		await open().exec(`${T}; ${A1}; alter table t rename to t2; alter table t2 rename column x to y`);

		const db = await reopenClean();
		expect(await failure(db, 'insert into t2 (id, y) values (1, -1)')).to.match(/Integrity assertion failed: a1/);
	});

	it('can read a view and a materialized view', async () => {
		await open().exec(`
			${T};
			create view v as select id, x from t;
			create materialized view mv as select id, x from t;
			create assertion over_view check (not exists (select 1 from v where x < 0));
			create assertion over_mv check (not exists (select 1 from mv where x > 100));
		`);

		const db = await reopenClean();
		expect(await failure(db, 'insert into t values (1, -1)')).to.match(/Integrity assertion failed: over_view/);
		expect(await failure(db, 'insert into t values (1, 101)')).to.match(/Integrity assertion failed: over_mv/);
	});

	it('is not used by the planner as a fact about the stored rows', async () => {
		// The rows are written first, as by a version that does not know the assertion.
		await open().exec(`${T}; insert into t values (1, -1); ${A1}`);

		const db = await reopenClean();
		expect(await rows(db, 'select id from t where x < 0')).to.deep.equal([{ id: 1 }]);
	});

	it('is reported, not enforced and kept in the catalog while a table it reads is missing', async () => {
		const setUp = `create table m (id integer primary key, x integer) using memory;
			create assertion over_m check (not exists (select 1 from m where x < 0))`;
		await open().exec(`${T}; ${setUp}`);

		const { db, result } = await reopen();
		expect(result.assertions).to.deep.equal([]);
		expect(result.errors.map(({ error }) => error.message)).to.have.lengthOf(1);
		expect(result.errors[0].error.message).to.match(/cannot import assertion 'main\.over_m'.*'?m'? not found/i);
		await db.exec('insert into t values (1, 1)');
		expect(await storedAssertion('over_m')).to.be.a('string');

		await db.exec(`${setUp}; drop assertion over_m`);
		expect(await storedAssertion('over_m')).to.be.undefined;
	});

	it('is reported, and does not stop writes, while a collation it names is not registered', async () => {
		const registerCollation = (db: Database): void => {
			db.registerCollation('FLIPPED', (a, b) => a < b ? 1 : a > b ? -1 : 0, { normalizer: s => s });
		};
		const first = open();
		registerCollation(first);
		await first.exec(`create table s (id integer primary key, name text) using store;
			create assertion no_bad check (not exists (select 1 from s where name collate flipped = 'bad'))`);

		const without = await reopen();
		expect(without.result.errors.map(({ error }) => error.message)).to.have.lengthOf(1);
		await without.db.exec(`insert into s values (1, 'ok')`);

		const { db, result } = await reopen(registerCollation);
		expect(result.errors).to.deep.equal([]);
		expect(await failure(db, `insert into s values (2, 'bad')`)).to.match(/Integrity assertion failed: no_bad/);
	});

	it('is reported while a materialized view it reads could not be loaded', async () => {
		const registerFunction = (db: Database): void => {
			db.createScalarFunction('twice', { numArgs: 1, deterministic: true, replicable: true }, x => Number(x) * 2);
		};
		const first = open();
		registerFunction(first);
		await first.exec(`${T}; create materialized view mv using store as select id, twice(x) as d from t;
			create assertion over_mv check (not exists (select 1 from mv where d < 0))`);

		const without = await reopen();
		expect(without.result.assertions).to.deep.equal([]);
		expect(without.result.errors.map(({ error }) => error.message).join()).to.match(/twice.*cannot import assertion 'main\.over_mv'.*'main\.mv'/s);

		const { db, result } = await reopen(registerFunction);
		expect(result.errors).to.deep.equal([]);
		expect(await failure(db, 'insert into t values (1, -1)')).to.match(/Integrity assertion failed: over_mv/);
	});

	it('can have the name of a table', async () => {
		await open().exec(`${T}; create assertion t check (not exists (select 1 from t where x < 0))`);

		const db = await reopenClean();
		expect(await failure(db, 'insert into t values (1, -1)')).to.match(/Integrity assertion failed: t/);
	});

	it('leaves the catalog unchanged when it is loaded', async () => {
		await open().exec(`${T}; ${A1}`);
		await reopenClean();
		await close();
		const once = await catalogText();
		await reopenClean();
		await close();
		expect(await catalogText()).to.deep.equal(once);
	});

	it('matches its declaration, so apply schema does not create it again', async () => {
		const declare = `declare schema main {
			table t (id integer primary key, x integer) using store;
			assertion a1 check (not exists (select 1 from t where x < 0 and not (x between -9 and -5)))
		}`;
		await open().exec(`${declare} apply schema main`);

		const db = await reopenClean();
		await db.exec(declare);
		expect(await rows(db, 'diff schema main')).to.deep.equal([]);
	});

	it('is left alone by create assertion if not exists at every open', async () => {
		const create = A1.replace('assertion', 'assertion if not exists');
		await open().exec(`${T}; ${create}`);
		const saved = await storedAssertion('a1');

		const db = await reopenClean();
		await db.exec(create);
		expect(await storedAssertion('a1')).to.equal(saved);
		expect(await failure(db, 'insert into t values (1, -1)')).to.match(/Integrity assertion failed: a1/);
	});
});
