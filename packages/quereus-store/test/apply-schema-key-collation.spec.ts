/**
 * `apply schema` and the collation the store gives an undecorated text key.
 *
 * `create table` keys such a column under the table's key collation (NOCASE by default,
 * `StoreModule.normalizeCreateSchema`). The schema differ has to expect that collation, not
 * the session's: comparing against the session default made the second apply of an unchanged
 * declaration re-key the table under BINARY.
 */

import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import { Database, asyncIterableToArray } from '@quereus/quereus';
import { StoreModule, createIsolatedStoreModule, type KVStoreProvider } from '../src/index.js';
import { createInMemoryProvider } from '../src/testing/memory-provider.js';

async function declareAndApply(db: Database, items: string): Promise<void> {
	await db.exec(`declare schema main { ${items} }`);
	await db.exec('apply schema main');
}

/** The statements the next `apply schema main` would run. */
async function planned(db: Database): Promise<unknown[]> {
	return (await asyncIterableToArray(db.eval('diff schema main'))).flatMap(row => Object.values(row));
}

function collationOf(db: Database, table: string, column: string): string | undefined {
	return db.schemaManager.getTable('main', table)?.columns.find(c => c.name === column)?.collation;
}

async function refusal(run: Promise<unknown>): Promise<string> {
	try {
		await run;
	} catch (e) {
		return (e as Error).message;
	}
	return expect.fail('expected the statement to be refused');
}

const PARTS = 'table parts { code text primary key, v text }';

for (const kind of ['bare', 'isolated'] as const) {
	describe(`apply schema and implicit text key collations (${kind} store)`, () => {
		let provider: KVStoreProvider;
		let db: Database;

		beforeEach(() => {
			provider = createInMemoryProvider();
			db = new Database();
			db.registerModule('store', kind === 'bare' ? new StoreModule(provider) : createIsolatedStoreModule({ provider }));
			db.setDefaultVtabName('store');
		});

		afterEach(async () => {
			await db.close();
			await provider.closeAll();
		});

		it('a second apply of the same declaration plans nothing and keeps the key', async () => {
			await declareAndApply(db, PARTS);
			await db.exec(`insert into parts values ('abc', 'x')`);

			expect(await planned(db)).to.deep.equal([]);
			await declareAndApply(db, PARTS);

			expect((await db.get(`select v from parts where code = 'ABC'`))?.v).to.equal('x');
			expect(await refusal(db.exec(`insert into parts values ('ABC', 'y')`))).to.match(/UNIQUE constraint failed/);
		});

		it('covers every text member of a composite key and of an all-columns key', async () => {
			await declareAndApply(db, `
				table pairs { a text, n integer, b text, note text, primary key (a, n, b) }
				table bag { a text, b text }
			`);
			expect(['a', 'b', 'note'].map(c => collationOf(db, 'pairs', c))).to.deep.equal(['NOCASE', 'NOCASE', 'BINARY']);
			expect(['a', 'b'].map(c => collationOf(db, 'bag', c))).to.deep.equal(['NOCASE', 'NOCASE']);
			expect(await planned(db)).to.deep.equal([]);
		});

		it('an index that names no collation follows its key column', async () => {
			await declareAndApply(db, `${PARTS} index by_code on parts (v, code)`);
			expect(await planned(db)).to.deep.equal([]);
		});

		it(`a table's own collation argument decides, over the session default too`, async () => {
			await db.exec(`pragma default_collation = 'nocase'`);
			await declareAndApply(db, `table parts { code text primary key, v text } using store (collation = 'BINARY')`);
			expect(collationOf(db, 'parts', 'code')).to.equal('BINARY');
			expect(await planned(db)).to.deep.equal([]);
		});

		it('an index on a materialized view is compared under the collations of its live columns', async () => {
			await declareAndApply(db, `
				${PARTS}
				materialized view codes using store as select code, v from parts
				index codes_by_code on codes (code)
			`);
			expect(collationOf(db, 'codes', 'code')).to.equal('NOCASE');
			expect(await planned(db)).to.deep.equal([]);
		});

		it('a column added later keeps the session default, even inside the key', async () => {
			await declareAndApply(db, 'table bag { a text }');
			await declareAndApply(db, `table bag { a text, b text default '' }`);
			expect(['a', 'b'].map(c => collationOf(db, 'bag', c))).to.deep.equal(['NOCASE', 'BINARY']);
			expect(db.schemaManager.getTable('main', 'bag')?.primaryKeyDefinition).to.have.lengthOf(2);
			expect(await planned(db)).to.deep.equal([]);
		});

		it('a renamed key column is compared with the column it was', async () => {
			await declareAndApply(db, `${PARTS} index by_code on parts (v, code)`);
			await db.exec(`declare schema main {
				table parts { sku text primary key with tags ("quereus.previous_name" = 'code'), v text }
				index by_code on parts (v, sku)
			}`);
			const statements = await planned(db);
			expect(statements).to.have.lengthOf(1);
			expect(statements[0]).to.match(/rename column/i);
		});

		it('a collation neither default would give moves to the one a fresh create gives', async () => {
			await declareAndApply(db, 'table parts { code text collate rtrim primary key, v text }');
			await declareAndApply(db, PARTS);
			expect(collationOf(db, 'parts', 'code')).to.equal('NOCASE');
			expect(await planned(db)).to.deep.equal([]);
		});

		describe('a key an earlier version already switched to BINARY', () => {
			const PARTS_NOCASE = 'table parts { code text collate nocase primary key, v text }';

			beforeEach(async () => {
				await declareAndApply(db, `${PARTS} index by_code on parts (v, code)`);
				await db.exec('alter table parts alter column code set collate binary');
				await db.exec(`insert into parts values ('abc', 'x')`);
			});

			it('is left alone', async () => {
				expect(await planned(db)).to.deep.equal([]);
			});

			it('is switched back by declaring collate nocase', async () => {
				await declareAndApply(db, `${PARTS_NOCASE} index by_code on parts (v, code)`);
				expect((await db.get(`select v from parts where code = 'ABC'`))?.v).to.equal('x');
				expect(await planned(db)).to.deep.equal([]);
			});

			it('is not switched back over keys that differ only in letter case', async () => {
				await db.exec(`insert into parts values ('ABC', 'y')`);
				expect(await refusal(declareAndApply(db, `${PARTS_NOCASE} index by_code on parts (v, code)`)))
					.to.match(/primary key collides/);
				expect(collationOf(db, 'parts', 'code')).to.equal('BINARY');
				expect(await asyncIterableToArray(db.eval('select code, v from parts order by code')))
					.to.deep.equal([{ code: 'ABC', v: 'y' }, { code: 'abc', v: 'x' }]);
			});
		});
	});
}

describe('apply schema and implicit text key collations after a reopen', () => {
	it('the same declaration plans nothing over the rehydrated catalog', async () => {
		const provider = createInMemoryProvider();
		const open = async () => {
			const db = new Database();
			const module = new StoreModule(provider);
			db.registerModule('store', module);
			db.setDefaultVtabName('store');
			const { errors } = await module.rehydrateCatalog(db);
			expect(errors, 'catalog rehydrates cleanly').to.have.lengthOf(0);
			await db.exec(`declare schema main { ${PARTS} index by_code on parts (v, code) }`);
			return { db, module };
		};

		const first = await open();
		await first.db.exec('apply schema main');
		await first.db.exec(`insert into parts values ('abc', 'x')`);
		await first.module.whenCatalogPersisted();
		await first.db.close();

		const second = await open();
		expect(await planned(second.db)).to.deep.equal([]);
		await second.db.exec('apply schema main');
		expect((await second.db.get(`select v from parts where code = 'ABC'`))?.v).to.equal('x');
		await second.db.close();
		await provider.closeAll();
	});
});
