import { expect } from 'chai';
import { Database } from '../../src/core/database.js';

/**
 * The DEFAULT / CHECK / `GENERATED ALWAYS AS` determinism gates fire on the
 * authoring statement only — never on catalog reload.
 *
 * `nondeterministic_schema` is a *session* option, so a table legitimately
 * declared while it was on is persisted and later rehydrated by a session that
 * has it off (quereus-store's `rehydrateCatalog` → `SchemaManager.importCatalog`
 * → `importTable`). A gate on the import path would fail the entire catalog
 * open rather than the one write that cannot be satisfied.
 *
 * These mirror a reopen in memory the way `module-name-canonicalization.spec.ts`
 * does: establish the table (so the memory module has a definition to connect
 * to), flip the pragma off, then re-import the persisted DDL.
 */
describe('Declaration-time determinism gates are not applied on catalog import', () => {
	let db: Database;

	beforeEach(() => {
		db = new Database();
	});

	afterEach(async () => {
		await db.close();
	});

	const reimport = async (ddl: string) => {
		await db.exec('pragma nondeterministic_schema = true');
		await db.exec(ddl);
		await db.exec('pragma nondeterministic_schema = false');
		await db.schemaManager.importCatalog([ddl]);
	};

	it('re-imports a GENERATED ALWAYS AS body holding a non-deterministic call', async () => {
		await reimport('create table g (id integer primary key, x integer generated always as (random()) stored)');
		expect(db.schemaManager.getTable('main', 'g')).to.not.be.undefined;
	});

	it('re-imports a non-deterministic DEFAULT', async () => {
		await reimport('create table d (id integer primary key, x integer default random())');
		expect(db.schemaManager.getTable('main', 'd')).to.not.be.undefined;
	});

	it('re-imports a non-deterministic CHECK', async () => {
		await reimport('create table c (id integer primary key, x integer check (x > random()))');
		expect(db.schemaManager.getTable('main', 'c')).to.not.be.undefined;
	});

	it('still rejects the same GENERATED declaration authored with the pragma off', async () => {
		try {
			await db.exec('create table r (id integer primary key, x integer generated always as (random()) stored)');
			expect.fail('expected the declaration to be rejected');
		} catch (e) {
			expect((e as Error).message).to.contain('Non-deterministic expression not allowed in GENERATED ALWAYS AS');
		}
		expect(db.schemaManager.getTable('main', 'r'), 'table must not be registered').to.be.undefined;
	});

	it('a re-imported DEFAULT holding a nested write is refused on insert — the write never executes', async () => {
		await db.exec('create table e (id integer primary key)');
		await db.exec('insert into e values (1)');
		// `create table` refuses this body, so establish the table with a plain default and
		// re-import the persisted DDL over it: import skips the declaration gates, so the
		// write-time build is what has to refuse it.
		await db.exec('create table t (id integer primary key, x integer default 0)');
		await db.schemaManager.importCatalog([
			'create table t (id integer primary key, x integer default ((select count(*) from (delete from e where id = 1 returning id) q)))',
		]);
		await expectRefusedLeavingE('insert into t (id) values (1)', /DEFAULT for column 'x' in table 't' contains a DELETE on 'e'/);
	});

	it('a re-imported DEFAULT holding a nested write is refused by an ON DELETE SET DEFAULT cascade', async () => {
		// The cascade inlines the default into its own UPDATE rather than building it as a
		// column default, so the refusal has to sit where the statement is assembled.
		await db.exec('pragma foreign_keys = true');
		await db.exec('create table e (id integer primary key)');
		await db.exec('insert into e values (1)');
		await db.exec('create table parent (id integer primary key)');
		await db.exec('insert into parent values (0), (1)');
		await db.exec('create table child (id integer primary key, pid integer null default 0 references parent(id) on delete set default)');
		await db.exec('insert into child values (10, 1)');
		await db.schemaManager.importCatalog([
			'create table child (id integer primary key, pid integer null default ((select count(*) - 1 from (delete from e where id = 1 returning id) q)) references parent(id) on delete set default)',
		]);
		await expectRefusedLeavingE('delete from parent where id = 1', /DEFAULT for column 'pid' in table 'child' contains a DELETE on 'e'/);
	});

	async function expectRefusedLeavingE(sql: string, refusal: RegExp): Promise<void> {
		let message = '';
		try {
			await db.exec(sql);
		} catch (e) {
			message = (e as Error).message;
		}
		expect(message).to.match(refusal);
		const left: unknown[] = [];
		for await (const row of db.eval('select id from e')) left.push(row);
		expect(left).to.deep.equal([{ id: 1 }]);
	}
});
