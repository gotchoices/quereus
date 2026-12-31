/**
 * A maintained table over a source whose NOT NULL is declared but not verified
 * (`ColumnSchema.notNullUnverified`) declares what its body declares: the shape check
 * compares declarations, and the table inherits the body's doubt, so its NOT NULL columns read
 * as declared-unverified and a violating row the source hands maintenance is stored and found.
 * See docs/materialized-views.md § Declared and verified NOT NULL.
 */

import { expect } from 'chai';
import { Database } from '../src/index.js';
import type { SqlValue } from '../src/common/types.js';
import { UnverifiedMemoryModule } from './util/unverified-module.js';

describe('Maintained table over an unverified NOT NULL source', () => {
	let db: Database;

	beforeEach(async () => {
		db = new Database();
		db.registerModule('fmem', new UnverifiedMemoryModule({ checks: false, foreignKeys: false }));
		await db.exec('create table src (id integer primary key, v text) using fmem');
		await db.exec(`insert into src values (1, 'a')`);
	});

	afterEach(async () => {
		await db.close();
	});

	async function rows(sql: string): Promise<Record<string, SqlValue>[]> {
		const out: Record<string, SqlValue>[] = [];
		for await (const row of db.eval(sql)) out.push(row);
		return out;
	}

	async function declaredNotNull(table: string): Promise<SqlValue[]> {
		return (await rows(`select "notnull" from table_info('${table}') order by cid`)).map(r => r.notnull);
	}

	/** `[nullable, declaredNotNull]` of each column the query announces. */
	async function announced(sql: string): Promise<[boolean, boolean | undefined][]> {
		const stmt = db.prepare(sql);
		try {
			return stmt.getColumnDefs().map(c => [c.type.nullable, c.type.declaredNotNull]);
		} finally {
			await stmt.finalize();
		}
	}

	/** A source row whose `v` breaks the declaration, handed to maintenance without re-validation. */
	async function reportViolator(): Promise<void> {
		await db.ingestExternalRowChanges([{ tableName: 'src', change: { op: 'insert', newRow: [2, null] } }]);
	}

	const unverified: [boolean, boolean | undefined][] = [[true, true], [true, true]];

	it('declares not null over the source, and reads it as unverified through a chain', async () => {
		await db.exec('create table mt (id integer primary key, v text) maintained as select id, v from src');
		expect(await declaredNotNull('mt')).to.deep.equal([1, 1]);
		expect(await announced('select id, v from mt')).to.deep.equal(unverified);
		await db.exec('create table mt2 (id integer primary key, v text) maintained as select id, v from mt');
		expect(await announced('select id, v from mt2')).to.deep.equal(unverified);
	});

	it('stores a violating row as given and finds it', async () => {
		await db.exec('create table mt (id integer primary key, v text) maintained as select id, v from src');
		await reportViolator();
		expect(await rows('select id from mt where v is null')).to.deep.equal([{ id: 2 }]);
		expect(await rows('select count(*) as n, count(v) as nv from mt')).to.deep.equal([{ n: 2, nv: 1 }]);
	});

	it('refuses a nullable declaration over a body that declares not null', async () => {
		let error: unknown;
		try {
			await db.exec('create table mt3 (id integer primary key, v text null) maintained as select id, v from src');
		} catch (e) {
			error = e;
		}
		expect(String(error)).to.match(/body derives not null but the table declares nullable/);
	});

	it('a materialized view creates its backing column not null and reads it as unverified', async () => {
		await db.exec('create materialized view mv as select id, v from src');
		expect(await declaredNotNull('mv')).to.deep.equal([1, 1]);
		expect(await announced('select id, v from mv')).to.deep.equal(unverified);
	});

	it('a body filter that proves not null derives a verified column', async () => {
		await db.exec('create table mt4 (id integer primary key, v text) maintained as select id, v from src where v is not null and id is not null');
		expect(await announced('select v from mt4')).to.deep.equal([[false, undefined]]);
	});

	/** `mt` is an ordinary table that holds the violating row and does not trust its NOT NULL. */
	async function expectDetachedInDoubt(): Promise<void> {
		expect(db.schemaManager.getTable('main', 'mt')).to.not.have.property('derivation');
		expect(await rows('select id from mt where v is null')).to.deep.equal([{ id: 2 }]);
		expect(await announced('select id, v from mt')).to.deep.equal([[false, undefined], [true, true]]);
	}

	it('drop maintained keeps the doubt of the column a stored row breaks', async () => {
		await db.exec('create table mt (id integer primary key, v text) maintained as select id, v from src');
		await reportViolator();
		await db.exec('alter table mt drop maintained');
		await expectDetachedInDoubt();
	});

	it('drop maintained on a stale table whose body no longer plans keeps the doubt', async () => {
		await db.exec('create table mt (id integer primary key, v text) maintained as select id, v from src');
		await reportViolator();
		await db.exec('alter table src drop column v');
		await db.exec('alter table mt drop maintained');
		await expectDetachedInDoubt();
	});

	it('drop maintained in a transaction keeps the doubt, since a rollback brings the violating row back', async () => {
		await db.exec('create table mt (id integer primary key, v text) maintained as select id, v from src');
		await reportViolator();
		await db.exec('begin');
		await db.ingestExternalRowChanges([{ tableName: 'src', change: { op: 'delete', oldRow: [2, null] } }]);
		await db.exec('alter table mt drop maintained');
		await db.exec('rollback');
		expect(await rows('select id from mt where v is null')).to.deep.equal([{ id: 2 }]);
	});

	it('the undo of a failed apply detaches without a scan and keeps the doubt', async () => {
		await db.exec(`
			create table mt (id integer primary key, v text);
			create table zz (id integer primary key, v text, constraint ck check (id > 5));
			declare schema main {
				table src { id integer primary key, v text } using fmem
				table mt { id integer primary key, v text } maintained as select id, v from src
				table zz { id integer primary key, v text, constraint ck check (id > 5) } maintained as select id, v from src
			}
		`);
		let error: unknown;
		await db.exec('apply schema main').catch(e => { error = e; });
		expect(String(error)).to.match(/CHECK constraint failed: ck/);
		expect(db.schemaManager.getTable('main', 'mt')).to.not.have.property('derivation');
		expect(await announced('select id, v from mt')).to.deep.equal(unverified);
	});

	it('drop maintained over rows that keep the declaration leaves a verified table', async () => {
		await db.exec('create table mt (id integer primary key, v text) maintained as select id, v from src');
		await db.exec('alter table mt drop maintained');
		expect(await announced('select id, v from mt')).to.deep.equal([[false, undefined], [false, undefined]]);
	});
});
