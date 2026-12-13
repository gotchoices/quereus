import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import { MemoryTableModule } from '../../src/vtab/memory/module.js';

/**
 * `SchemaManager.removeSchema` (DETACH) fires no per-table event — only one whole-schema
 * `schema_removed`, after this release — so the row-time maintenance state of the tables it
 * removes must be released directly. A plan left
 * behind stays indexed under its source table and runs on the next write to it, against
 * a backing table that is no longer in the catalog.
 */
describe('removeSchema releases maintenance plans', () => {
	let db: Database;

	beforeEach(() => {
		db = new Database();
	});

	afterEach(async () => {
		await db.close();
	});

	async function rows(sql: string): Promise<Record<string, unknown>[]> {
		const out: Record<string, unknown>[] = [];
		for await (const row of db.eval(sql)) out.push(row);
		return out;
	}

	// The second declaration goes to a fresh module instance — re-applying the schema over
	// another store — because the memory module keeps its own tables across a detach.
	async function declareChain(using: string): Promise<void> {
		await db.exec(`create table aux.EntityTag (id integer primary key, tag text) ${using} maintained as select id, kind as tag from main.Entity`);
		await db.exec(`create table aux.TagCount (tag text primary key, n integer) ${using} maintained as select tag, count(*) as n from aux.EntityTag group by tag`);
	}

	it('releases a removed chain: source writes succeed and the chain re-declares', async () => {
		await db.exec('create table main.Entity (id integer primary key, kind text)');
		await db.exec(`insert into main.Entity values (1, 'x'), (2, 'y')`);
		db.schemaManager.addSchema('aux');
		await declareChain('');

		db.schemaManager.removeSchema('aux');
		expect(db.isMaintenanceLive('aux', 'EntityTag'), 'EntityTag plan released').to.equal(false);
		expect(db.isMaintenanceLive('aux', 'TagCount'), 'TagCount plan released').to.equal(false);
		await db.exec(`insert into main.Entity values (3, 'x')`);

		db.registerModule('store2', new MemoryTableModule());
		db.schemaManager.addSchema('aux');
		await declareChain('using store2');
		await db.exec(`insert into main.Entity values (4, 'x'), (5, 'y')`);

		const maintained = await rows('select tag, n from aux.TagCount order by tag');
		const rebuilt = await rows('select kind as tag, count(*) as n from main.Entity group by kind order by tag');
		expect(maintained).to.deep.equal(rebuilt);
		expect(maintained).to.deep.equal([{ tag: 'x', n: 3 }, { tag: 'y', n: 2 }]);
	});

	it('marks a maintained table in another schema stale when its source schema is removed', async () => {
		db.schemaManager.addSchema('aux');
		await db.exec('create table aux.S (id integer primary key, v integer)');
		await db.exec('create table main.M (id integer primary key, v integer) maintained as select id, v from aux.S');
		expect(db.isMaintenanceLive('main', 'M')).to.equal(true);

		db.schemaManager.removeSchema('aux');
		expect(db.isMaintenanceLive('main', 'M'), 'dependent marked stale, as on a source drop').to.equal(false);
	});

	it('rebuilds a derived-row FK validator whose parent was in the removed schema', async () => {
		db.schemaManager.addSchema('aux');
		await db.exec('create table aux.P (id integer primary key)');
		await db.exec(`insert into aux.P values (1)`);
		await db.exec('create table main.S (id integer primary key, p integer null)');
		await db.exec('create table main.M (id integer primary key, p integer null references aux.P(id)) maintained as select id, p from main.S');
		await db.exec(`insert into main.S values (1, 1)`);

		db.schemaManager.removeSchema('aux');
		expect(db.isMaintenanceLive('main', 'M'), 'a constraint-only dependency does not stale the derivation').to.equal(true);
		let error: unknown;
		try {
			await db.exec(`insert into main.S values (2, 1)`);
		} catch (err) {
			error = err;
		}
		expect(String(error)).to.match(/FOREIGN KEY constraint failed.*missing 'aux\.P'/);
		await db.exec(`insert into main.S values (3, null)`);
	});
});
