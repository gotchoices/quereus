/**
 * The ingestion seam's constraint check (docs/mv-ingestion.md § Trust boundary): rows a host
 * wrote straight into storage and reported through `Database.ingestExternalRowChanges` are
 * never refused, but each NOT NULL, CHECK and foreign key they break is marked unverified, so
 * the optimizer stops leaving those rows out of query results. One that still holds stays
 * verified.
 */

import { expect } from 'chai';
import { Database } from '../src/core/database.js';
import type { ExternalRowChange } from '../src/core/database-internal.js';
import type { SqlValue } from '../src/common/types.js';
import { directWrite } from './util/direct-write.js';

function chg(tableName: string, change: ExternalRowChange['change']): ExternalRowChange {
	return { tableName, change };
}

describe('Ingestion seam marks the constraints reported rows break', () => {
	let db: Database;
	beforeEach(() => { db = new Database(); });
	afterEach(async () => { await db.close(); });

	async function rows(sql: string): Promise<Array<Record<string, SqlValue>>> {
		const out: Array<Record<string, SqlValue>> = [];
		for await (const row of db.eval(sql)) out.push(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])));
		return out;
	}

	it('a NULL in a NOT NULL column is found by queries, over the source and a table maintained from it', async () => {
		await db.exec('create table src (id integer primary key, v text not null)');
		await db.exec('create table mt (id integer primary key, v text not null) maintained as select id, v from src');
		await db.exec(`insert into src values (1, 'a')`);

		await directWrite(db, 'src', 'insert', [2, null]);
		await db.ingestExternalRowChanges([chg('src', { op: 'insert', newRow: [2, null] })]);

		expect(await rows(`select notnull_verified from table_info('src') where name = 'v'`)).to.deep.equal([{ notnull_verified: 0 }]);
		expect(await rows('select id from src where v is null')).to.deep.equal([{ id: 2 }]);
		expect(await rows('select id from mt where v is null')).to.deep.equal([{ id: 2 }]);
	});

	it('marks a multi-column CHECK only when a reported row breaks it', async () => {
		await db.exec('create table broken (id integer primary key, a integer, b integer, constraint lt check (a < b))');
		await db.exec('create table clean (id integer primary key, a integer, b integer, constraint lt check (a < b))');

		await directWrite(db, 'broken', 'insert', [1, 5, 1]);
		await directWrite(db, 'clean', 'insert', [1, 1, 5]);
		await db.ingestExternalRowChanges([
			chg('broken', { op: 'insert', newRow: [1, 5, 1] }),
			chg('clean', { op: 'insert', newRow: [1, 1, 5] }),
		]);

		expect(await rows(`select verified from check_constraint_info('broken')`)).to.deep.equal([{ verified: 0 }]);
		expect(await rows(`select verified from check_constraint_info('clean')`)).to.deep.equal([{ verified: 1 }]);
		expect(await rows('select id from broken where a >= b')).to.deep.equal([{ id: 1 }]);
	});

	it('judges a CHECK without the conjuncts that read a mutation-context variable', async () => {
		await db.exec('create table t (id integer primary key, a integer, check (a > 0 and who > 0)) with context (who integer)');

		await directWrite(db, 't', 'insert', [1, 5]);
		await db.ingestExternalRowChanges([chg('t', { op: 'insert', newRow: [1, 5] })]);
		expect(await rows(`select verified from check_constraint_info('t')`)).to.deep.equal([{ verified: 1 }]);

		await directWrite(db, 't', 'insert', [2, -1]);
		await db.ingestExternalRowChanges([chg('t', { op: 'insert', newRow: [2, -1] })]);
		expect(await rows(`select verified from check_constraint_info('t')`)).to.deep.equal([{ verified: 0 }]);
		expect(await rows('select id from t where a <= 0')).to.deep.equal([{ id: 2 }]);
	});

	it('judges a child row against the parents in storage after the whole batch', async () => {
		await db.exec('create table p (id integer primary key)');
		await db.exec('create table c (id integer primary key, pid integer references p(id))');

		// The child is reported before its parent; both are already in storage.
		await directWrite(db, 'c', 'insert', [1, 10]);
		await directWrite(db, 'p', 'insert', [10]);
		await db.ingestExternalRowChanges([
			chg('c', { op: 'insert', newRow: [1, 10] }),
			chg('p', { op: 'insert', newRow: [10] }),
		]);
		expect(await rows(`select verified from foreign_key_info('c')`)).to.deep.equal([{ verified: 1 }]);

		await directWrite(db, 'c', 'insert', [2, 99]);
		await db.ingestExternalRowChanges([chg('c', { op: 'insert', newRow: [2, 99] })]);
		expect(await rows(`select verified from foreign_key_info('c')`)).to.deep.equal([{ verified: 0 }]);
	});

	it('marks a key a reported parent delete orphans, unless the FK-actions facet cascades it', async () => {
		await db.exec('create table p (id integer primary key)');
		await db.exec('create table c (id integer primary key, pid integer references p(id))');
		await db.exec('create table pc (id integer primary key)');
		await db.exec('create table cc (id integer primary key, pid integer references pc(id) on delete cascade)');
		await db.exec('insert into p values (1); insert into c values (1, 1)');
		await db.exec('insert into pc values (1); insert into cc values (1, 1)');

		await directWrite(db, 'p', 'delete', undefined, [1]);
		await db.ingestExternalRowChanges([chg('p', { op: 'delete', oldRow: [1] })]);
		expect(await rows(`select verified from foreign_key_info('c')`)).to.deep.equal([{ verified: 0 }]);

		await directWrite(db, 'pc', 'delete', undefined, [1]);
		await db.ingestExternalRowChanges([chg('pc', { op: 'delete', oldRow: [1] })], { applyForeignKeyActions: true });
		expect(await rows(`select verified from foreign_key_info('cc')`)).to.deep.equal([{ verified: 1 }]);
		expect(await rows('select id from cc')).to.deep.equal([]);
	});

	it('the whole-table check judges every stored row, and the keys an unlisted table declares into a listed one', async () => {
		await db.exec('create table p (id integer primary key, v text not null)');
		await db.exec('create table c (id integer primary key, pid integer null references p(id))');

		// Never reported to the seam: only the whole-table check sees these rows.
		await directWrite(db, 'p', 'insert', [1, null]);
		await directWrite(db, 'c', 'insert', [1, 99]);
		await db.markConstraintsBrokenByStoredRows([{ tableName: 'p' }]);

		expect(await rows(`select notnull_verified from table_info('p') where name = 'v'`)).to.deep.equal([{ notnull_verified: 0 }]);
		expect(await rows(`select verified from foreign_key_info('c')`)).to.deep.equal([{ verified: 0 }]);
	});
});
