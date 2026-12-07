/**
 * Tests for the `delegatesNotNullBackfill` module capability.
 *
 * `runAddColumn` (runtime/emit/alter-table.ts) normally rejects
 * `ALTER TABLE … ADD COLUMN <NOT NULL, no usable DEFAULT>` on a non-empty
 * table via `validateNotNullBackfill`, BEFORE dispatching to the module. A
 * module that advertises `delegatesNotNullBackfill` opts out of that
 * engine-generic rejection so the decision is owned entirely by its
 * `alterTable`. Native modules leave the flag off, so their (and Quereus's
 * own) behavior is unchanged. Because APPLY SCHEMA re-executes generated DDL
 * through the same `emitAlterTable` path, the capability covers it too.
 */

import { expect } from 'chai';
import { Database } from '../src/index.js';
import type { SqlValue } from '../src/common/types.js';
import { TotalMemoryModule } from './util/unverified-module.js';

async function collect(db: Database, sql: string): Promise<Record<string, SqlValue>[]> {
	const rows: Record<string, SqlValue>[] = [];
	for await (const row of db.eval(sql)) rows.push(row);
	return rows;
}

describe('ALTER TABLE ADD COLUMN NOT NULL backfill delegation', () => {
	let db: Database;

	afterEach(async () => {
		if (db) await db.close();
	});

	it('native module still rejects NOT NULL ADD COLUMN on a non-empty table', async () => {
		db = new Database();
		// Default 'memory' module does not advertise the capability.
		await db.exec(`create table t (id integer primary key)`);
		await db.exec(`insert into t values (1), (2)`);

		let err: Error | undefined;
		try {
			await db.exec(`alter table t add column required text not null`);
		} catch (e) {
			err = e as Error;
		}
		expect(err, 'expected NOT NULL backfill rejection').to.exist;
		// The substrings the sqllogic conformance suite (41-alter-table) checks.
		expect(err!.message).to.match(/NOT NULL/);
	});

	it('delegating module: engine skips the check and ADD COLUMN succeeds', async () => {
		db = new Database();
		db.registerModule('total', new TotalMemoryModule());
		db.setDefaultVtabName('total');

		await db.exec(`create table t (id integer primary key)`);
		await db.exec(`insert into t values (1), (2)`);

		// Would be rejected engine-side for a native module; here it is delegated.
		await db.exec(`alter table t add column required text not null`);

		const table = db.schemaManager.getTable('main', 't');
		expect(table, 'table should still exist').to.exist;
		const col = table!.columns.find(c => c.name === 'required');
		expect(col, 'new column should be present').to.exist;
		expect(col!.notNull, 'column carries declared NOT NULL shape').to.equal(true);

		// The module marked the column unverified, so the planner must not announce it as never-null.
		const stmt = db.prepare(`select required from t`);
		try {
			const type = stmt.getColumnDefs()[0].type;
			expect(type.nullable, 'announced nullable on read').to.equal(true);
			expect(type.declaredNotNull, 'keeps the declared NOT NULL').to.equal(true);
		} finally {
			await stmt.finalize();
		}

		// Pre-existing rows are carried forward (backfilled NULL).
		const rows = await collect(db, `select id, required from t order by id`);
		expect(rows).to.deep.equal([
			{ id: 1, required: null },
			{ id: 2, required: null },
		]);
	});

	it('delegating module: a column mandatory only via the session option is delegated too', async () => {
		db = new Database();
		db.registerModule('total', new TotalMemoryModule());
		db.setDefaultVtabName('total');

		await db.exec(`create table t (id integer primary key)`);
		await db.exec(`insert into t values (1), (2)`);

		// No `not null` in the statement text, but `default_column_nullability` ships as
		// `not_null`, so the column IS mandatory. The engine gate must skip it (delegated)
		// and the module must relax it — a gate that pattern-matched the text on either
		// side would reject an add the capability exists to permit.
		await db.exec(`alter table t add column tier text`);

		const col = db.schemaManager.getTable('main', 't')!.columns.find(c => c.name === 'tier');
		expect(col!.notNull, 'column carries the resolved NOT NULL shape').to.equal(true);

		const rows = await collect(db, `select id, tier from t order by id`);
		expect(rows).to.deep.equal([
			{ id: 1, tier: null },
			{ id: 2, tier: null },
		]);
	});

	it('delegating module: `default null` supplies no value and is delegated too', async () => {
		db = new Database();
		db.registerModule('total', new TotalMemoryModule());
		db.setDefaultVtabName('total');

		await db.exec(`create table t (id integer primary key)`);
		await db.exec(`insert into t values (1)`);

		// A DEFAULT that folds to NULL is not a value source; the module must treat it as
		// it treats a missing DEFAULT rather than handing a mandatory column to the base
		// manager, which would reject it.
		await db.exec(`alter table t add column extra text default null`);

		const col = db.schemaManager.getTable('main', 't')!.columns.find(c => c.name === 'extra');
		expect(col!.notNull).to.equal(true);
		expect(await collect(db, `select id, extra from t`)).to.deep.equal([{ id: 1, extra: null }]);
	});

	it('delegating module: `is not null` conjuncts let one maintained-table declaration fit both modules', async () => {
		db = new Database();
		db.registerModule('total', new TotalMemoryModule());

		await db.exec(`create table t (id integer primary key) using total`);
		await db.exec(`insert into t values (1), (2)`);
		await db.exec(`alter table t add column required text not null`);
		await db.exec(`create table m (id integer primary key, required text not null) using memory`);
		await db.exec(`insert into m values (1, 'y')`);

		// Over the delegating module the added column reads nullable (its NOT NULL is unverified),
		// so the body needs `is not null` on it for the table to declare it verified; the rows
		// carried forward with NULL are filtered out. On `id` the conjunct is redundant.
		const body = (source: string) => `select id, required from ${source} where id is not null and required is not null`;
		await db.exec(`create table mt (id integer primary key, required text) maintained as ${body('t')}`);
		expect(await collect(db, `select * from mt`)).to.deep.equal([]);
		await db.exec(`update t set required = 'x' where id = 1`);
		expect(await collect(db, `select * from mt order by id`)).to.deep.equal([{ id: 1, required: 'x' }]);

		await db.exec(`create table mm (id integer primary key, required text) maintained as ${body('m')}`);
		expect(await collect(db, `select * from mm`)).to.deep.equal([{ id: 1, required: 'y' }]);
	});

	it('APPLY SCHEMA over a delegating module does not abort on NOT NULL ADD COLUMN', async () => {
		db = new Database();
		db.registerModule('total', new TotalMemoryModule());
		db.setDefaultVtabName('total');

		// Create a table with rows, then declare a wider schema and apply it.
		// The diff produces an ADD COLUMN <NOT NULL, no DEFAULT> against a
		// non-empty table — which must not abort the reconciliation.
		await db.exec(`create table users (id integer primary key, name text not null)`);
		await db.exec(`insert into users values (1, 'Alice'), (2, 'Bob')`);

		await db.exec(`
			declare schema main {
				table users {
					id INTEGER PRIMARY KEY,
					name TEXT NOT NULL,
					tier TEXT NOT NULL
				}
			}
		`);
		await db.exec(`apply schema main;`);

		const table = db.schemaManager.getTable('main', 'users');
		expect(table!.columns.map(c => c.name)).to.deep.equal(['id', 'name', 'tier']);

		const rows = await collect(db, `select id, name, tier from users order by id`);
		expect(rows).to.deep.equal([
			{ id: 1, name: 'Alice', tier: null },
			{ id: 2, name: 'Bob', tier: null },
		]);
	});
});
