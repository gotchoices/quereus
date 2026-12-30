/**
 * An assertion through `generateAssertionDDL` and `SchemaManager.importCatalog`, the path by
 * which a storage module saves and restores one, without the store.
 */

import { expect } from 'chai';
import { Database } from '../src/core/database.js';
import { generateAssertionDDL } from '../src/schema/ddl-generator.js';
import type { IntegrityAssertionSchema } from '../src/schema/assertion.js';

describe('Assertion import', () => {
	let db: Database;

	beforeEach(async () => {
		db = new Database();
		await db.exec('create table t (id integer primary key, x integer)');
	});
	afterEach(async () => { await db.close(); });

	function assertion(name: string, schemaName = 'main'): IntegrityAssertionSchema | undefined {
		return db.schemaManager.getSchema(schemaName)?.getAssertion(name);
	}

	async function failure(run: () => Promise<unknown>): Promise<string> {
		try {
			await run();
		} catch (e) {
			return (e as Error).message;
		}
		return 'no error';
	}

	it('restores the assertion its DDL describes', async () => {
		await db.exec(`create assertion temp."Odd name" check (not exists (select 1 from main.t where x < 0))`);
		const created = assertion('odd name', 'temp')!;
		const ddl = generateAssertionDDL(created);
		await db.exec('drop assertion temp."Odd name"');

		expect((await db.schemaManager.importCatalog([ddl])).assertions).to.deep.equal(['temp.Odd name']);
		const imported = assertion('odd name', 'temp')!;
		expect(imported.unverified).to.equal(true);
		expect(imported.violationSql).to.equal(created.violationSql);
		expect(imported.dependentTables?.map(({ base }) => base)).to.deep.equal(['main.t']);
		expect(generateAssertionDDL(imported)).to.equal(ddl);
		expect(await failure(() => db.exec('insert into t values (1, -1)'))).to.match(/Integrity assertion failed: temp\.Odd name/);
	});

	it('leaves no schema behind for an assertion it refuses', async () => {
		const run = () => db.schemaManager.importCatalog(['create assertion later.a check (not exists (select 1 from missing))']);
		expect(await failure(run)).to.match(/cannot import assertion 'later\.a': .*missing/);
		expect(db.schemaManager.getSchema('later')).to.be.undefined;
	});

	it('refuses a body that writes', async () => {
		const run = () => db.schemaManager.importCatalog(['create assertion a check (not exists (delete from t where x < 0 returning id))']);
		expect(await failure(run)).to.match(/cannot import assertion 'main\.a': .*contains a DELETE on 't'/);
		expect(assertion('a')).to.be.undefined;
	});

	it('keeps the assertion that already has the name, and refuses another definition', async () => {
		await db.exec('create assertion a check (not exists (select 1 from t where x < 0))');
		const live = assertion('a');

		await db.schemaManager.importCatalog([generateAssertionDDL(live!)]);
		expect(assertion('a')).to.equal(live);

		const run = () => db.schemaManager.importCatalog(['create assertion a check (not exists (select 1 from t where x < 5))']);
		expect(await failure(run)).to.match(/another definition already exists/);
		expect(assertion('a')).to.equal(live);
	});

	it('stays unverified when a rename rewrites its body', async () => {
		await db.schemaManager.importCatalog(['create assertion a check (not exists (select 1 from t where x < 0))']);
		await db.exec('alter table t rename to t2; alter table t2 rename column x to y');

		const renamed = assertion('a')!;
		expect(generateAssertionDDL(renamed)).to.equal('create assertion main.a check (not exists (select 1 from t2 where y < 0))');
		expect(renamed.unverified).to.equal(true);
	});
});
