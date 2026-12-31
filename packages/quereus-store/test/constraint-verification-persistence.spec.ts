/**
 * The record of unverified constraints: a database opened again distrusts the foreign keys, CHECKs and
 * NOT NULLs that were distrusted when it was last used.
 * See docs/store-catalog-persistence.md § Unverified constraints.
 */

import { describe, it, beforeEach } from 'mocha';
import { expect } from 'chai';
import { Database, MemoryTableModule, asyncIterableToArray } from '@quereus/quereus';
import { IsolationModule } from '@quereus/isolation';
import {
	CONSTRAINT_VERIFICATION_META_NAME,
	StoreModule,
	buildDataKey,
	buildMetaCatalogKey,
	bytesEqual,
	serializeRow,
	type KVStoreProvider,
	type RehydrationResult,
} from '../src/index.js';
import { createInMemoryProvider } from '../src/testing/index.js';

const ENTRY_KEY = buildMetaCatalogKey(CONSTRAINT_VERIFICATION_META_NAME);

describe('unverified constraints across a reopen', () => {
	let provider: KVStoreProvider;

	beforeEach(() => { provider = createInMemoryProvider(); });

	/** A new database over what is stored. The one before it is never closed, as after a crash. */
	async function open(wrapped = false): Promise<{ db: Database; result: RehydrationResult }> {
		const db = new Database();
		const mod = new StoreModule(provider);
		db.registerModule('store', wrapped ? new IsolationModule({ underlying: mod, overlay: new MemoryTableModule() }) : mod);
		return { db, result: await mod.rehydrateCatalog(db) };
	}

	async function openCleanly(wrapped = false): Promise<Database> {
		const { db, result } = await open(wrapped);
		expect(result.errors).to.deep.equal([]);
		return db;
	}

	async function rows(db: Database, sql: string): Promise<unknown[]> {
		return asyncIterableToArray(db.eval(sql));
	}

	async function createParentAndChild(db: Database): Promise<void> {
		await db.exec('create table p (id integer primary key) using store');
		await db.exec('create table c (id integer primary key, pid integer not null references p(id)) using store');
		await db.exec('insert into p values (1)');
		await db.exec('insert into c values (1, 1)');
	}

	async function insertOrphan(db: Database): Promise<void> {
		await db.exec('pragma foreign_keys = false');
		try {
			await db.exec('insert into c values (2, 99)');
		} finally {
			await db.exec('pragma foreign_keys = true');
		}
	}

	async function expectOrphanFound(db: Database, child: string): Promise<void> {
		expect(await rows(db, `select id from ${child} where not exists (select 1 from p where p.id = ${child}.pid)`)).to.deep.equal([{ id: 2 }]);
		expect(await rows(db, `select verified from foreign_key_info('${child}')`)).to.deep.equal([{ verified: 0 }]);
	}

	/** Have the catalog store refuse the record as long as `refuses` says so. */
	async function refuseRecord(refuses: () => boolean): Promise<void> {
		const catalog = await provider.getCatalogStore();
		const put = catalog.put.bind(catalog);
		catalog.put = async (key, value, options) => {
			if (bytesEqual(key, ENTRY_KEY) && refuses()) throw new Error('disk full');
			await put(key, value, options);
		};
	}

	for (const wrapped of [false, true]) {
		it(`an orphan stored with foreign_keys off is still found${wrapped ? ', behind the isolation wrapper' : ''}`, async () => {
			const db = await openCleanly(wrapped);
			await createParentAndChild(db);
			await insertOrphan(db);
			await expectOrphanFound(await openCleanly(wrapped), 'c');
		});
	}

	it('the doubt follows a renamed table', async () => {
		const db = await openCleanly();
		await createParentAndChild(db);
		await insertOrphan(db);
		await db.exec('alter table c rename to c2');
		await expectOrphanFound(await openCleanly(), 'c2');
	});

	it('a commit stores no unchecked row while the record cannot be saved', async () => {
		const db = await openCleanly();
		await createParentAndChild(db);
		let full = true;
		await refuseRecord(() => full);

		let error: unknown;
		await insertOrphan(db).catch(e => { error = e; });
		expect(error).to.be.instanceOf(Error).with.property('message').that.matches(/Could not save which constraints .*disk full/);
		expect(await rows(db, 'select id from c')).to.deep.equal([{ id: 1 }]);
		expect(await rows(await openCleanly(), 'select id from c')).to.deep.equal([{ id: 1 }]);

		full = false;
		await insertOrphan(db);
		await expectOrphanFound(await openCleanly(), 'c');
	});

	it('in a transaction the commit reports the record that cannot be saved, not the statement whose row is pending', async () => {
		const db = await openCleanly();
		await createParentAndChild(db);
		await refuseRecord(() => true);
		await db.exec('pragma foreign_keys = false');
		await db.exec('begin');
		await db.exec('insert into c values (2, 99)');

		let error: unknown;
		await db.exec('commit').catch(e => { error = e; });
		expect(error).to.be.instanceOf(Error).with.property('message').that.matches(/Could not save which constraints/);
		expect(await rows(await openCleanly(), 'select id from c')).to.deep.equal([{ id: 1 }]);
	});

	it('a commit makes up for one failed write of the record', async () => {
		const db = await openCleanly();
		await createParentAndChild(db);
		let refusals = 1;
		await refuseRecord(() => refusals-- > 0);
		await insertOrphan(db);
		await expectOrphanFound(await openCleanly(), 'c');
	});

	it('an unreadable record leaves every constraint unverified, and the tables load', async () => {
		await createParentAndChild(await openCleanly());
		await (await provider.getCatalogStore()).put(ENTRY_KEY, new TextEncoder().encode('{"tables":{"main.c":{"checks":"x"}}}'));
		const db = await openCleanly();
		expect(await rows(db, `select verified from foreign_key_info('c')`)).to.deep.equal([{ verified: 0 }]);
		expect(await rows(db, `select name, notnull_verified from table_info('c') order by name`))
			.to.deep.equal([{ name: 'id', notnull_verified: 0 }, { name: 'pid', notnull_verified: 0 }]);
	});

	it('the CHECK of a view that could not be imported is trusted again once the view is refilled', async () => {
		const checkVerified = (db: Database): Promise<unknown[]> => rows(db, `select verified from check_constraint_info('mt')`);
		const first = await openCleanly();
		await first.exec('create table src (id integer primary key, v integer not null) using store');
		await first.exec('insert into src values (1, 1)');
		await first.exec(`create table mt (id integer not null primary key, v integer not null, constraint ck check (v > 0))
			using store maintained as select id, v from src`);
		await (await provider.getStore('main', 'src')).put(buildDataKey([2]), serializeRow([2, -5]));

		const { db: second, result } = await open();
		expect(result.errors.map(({ error }) => error.message)).to.have.lengthOf(1);
		expect(result.errors[0].error.message).to.match(/CHECK constraint failed: ck/);
		expect(await checkVerified(second)).to.deep.equal([{ verified: 0 }]);
		await second.exec('update src set v = 5 where id = 2');

		expect(await checkVerified(await openCleanly())).to.deep.equal([{ verified: 1 }]);
		// It was saved as well, not only set for that session.
		const saved = await (await provider.getCatalogStore()).get(ENTRY_KEY);
		expect(new TextDecoder().decode(saved)).to.equal('{"tables":{}}');
	});
});
