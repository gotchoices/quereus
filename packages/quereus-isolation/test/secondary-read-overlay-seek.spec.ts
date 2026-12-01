/**
 * A merged read through a secondary index takes the staged rows inside its window from
 * seeks of the overlay's own copy of that index, not from a scan of every staged row
 * (`IsolatedTable.overlayCandidates`, `planOverlayIndexSeeks` in overlay-seek.ts).
 *
 * The overlay is a `CountingMemoryModule`, so a test can prove the read was served by
 * seeks: a full overlay scan returns the same rows and differs only in what it costs.
 */

import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import { Database, MemoryTableModule, asyncIterableToArray } from '@quereus/quereus';
import type { SqlValue } from '@quereus/quereus';
import { IsolationModule } from '../src/index.js';
import { CountingMemoryModule } from './counting-memory-module.js';

/** Staged rows per test — far above what any seek below should touch. */
const STAGED = 1000;
/** The most overlay rows a seeking read below may yield; a full scan yields about {@link STAGED}. */
const SEEK_BUDGET = 20;

describe('merged secondary-index reads seek the overlay index', () => {
	let db: Database;
	let overlay: CountingMemoryModule;

	beforeEach(() => {
		db = new Database();
		overlay = new CountingMemoryModule();
		db.registerModule('isolated', new IsolationModule({ underlying: new MemoryTableModule(), overlay }));
	});

	afterEach(async () => {
		await db.close();
	});

	/** The `id` column of `sql`'s rows, sorted in JS (an `order by` could change the plan). */
	async function ids(sql: string): Promise<number[]> {
		const rows = await asyncIterableToArray(db.eval(sql));
		return rows.map(r => r.id as number).sort((a, b) => a - b);
	}

	async function insertAll(table: string, rows: readonly SqlValue[][]): Promise<void> {
		const ins = db.prepare(`insert into ${table} values (${rows[0].map(() => '?').join(', ')})`);
		for (const row of rows) await ins.run([...row]);
		await ins.finalize();
	}

	/**
	 * Stages `rows` in an open transaction around one run of `read`: the first row, then
	 * `read` (which builds the overlay's key index while the overlay is small), then the
	 * rest. Returns a second run of `read` and the overlay rows it yielded. A write path
	 * that discarded the key index would make that run rebuild it with a full overlay scan,
	 * and the count shows that too.
	 */
	async function stageThenRead(table: string, rows: readonly SqlValue[][], read: string): Promise<{ ids: number[]; overlayRows: number }> {
		await db.exec('begin');
		await insertAll(table, rows.slice(0, 1));
		await ids(read);
		await insertAll(table, rows.slice(1));
		overlay.rowsYielded = 0;
		const result = await ids(read);
		return { ids: result, overlayRows: overlay.rowsYielded };
	}

	async function expectPlanUses(sql: string, indexName: string): Promise<void> {
		const plan = await asyncIterableToArray(db.eval('select detail from query_plan(?)', [sql]));
		expect(plan.map(r => String(r.detail)).join('\n'), 'the read must take the secondary-index path').to.include(`USING ${indexName}`);
	}

	it('an equality read yields only its matching staged rows, however many are staged', async () => {
		await db.exec('create table t (id integer primary key, g integer) using isolated');
		await db.exec('create index t_g on t(g)');
		await insertAll('t', Array.from({ length: 200 }, (_, i) => [i, i % 50]));

		// Staged g = 7 rows: ids 1000, 1250, 1500, 1750.
		const staged = Array.from({ length: STAGED }, (_, i) => [1000 + i, i % 250 === 0 ? 7 : 100 + i]);
		const { ids: result, overlayRows } = await stageThenRead('t', staged, 'select id from t where g = 7');
		await db.exec('rollback');

		expect(result).to.deep.equal([7, 57, 107, 157, 1000, 1250, 1500, 1750]);
		expect(overlayRows, `the read must seek the overlay (yielded ${overlayRows} of ${STAGED} staged rows)`).to.be.at.most(SEEK_BUDGET);
	});

	it('an equality on the leading column of a two-column index seeks a key prefix', async () => {
		await db.exec('create table p (id integer primary key, a integer, b integer) using isolated');
		await db.exec('create index p_ab on p(a, b)');
		await insertAll('p', Array.from({ length: 200 }, (_, i) => [i, i % 20, i]));

		// Staged a = 3 rows, each under a different b: ids 1000, 1250, 1500, 1750.
		const staged = Array.from({ length: STAGED }, (_, i) => [1000 + i, i % 250 === 0 ? 3 : 1000 + i, i]);
		const { ids: result, overlayRows } = await stageThenRead('p', staged, 'select id from p where a = 3');
		await db.exec('rollback');

		expect(result).to.deep.equal([3, 23, 43, 63, 83, 103, 123, 143, 163, 183, 1000, 1250, 1500, 1750]);
		expect(overlayRows, `the prefix read must seek the overlay (yielded ${overlayRows})`).to.be.at.most(SEEK_BUDGET);
	});

	it('a key-list read admits staged rows equal to a whole key, not to the cross product of its columns', async () => {
		await db.exec('create table k (id integer primary key, a integer, b integer) using isolated');
		await db.exec('create index k_ab on k(a, b)');
		await insertAll('k', [[1, 1, 10], [2, 2, 20]]);
		const read = 'select id from k where (a = 1 and b = 10) or (a = 2 and b = 20)';
		await expectPlanUses(read, 'k_ab');

		// Ids 3 and 4 pair each key's `a` with the other key's `b`.
		await db.exec('begin');
		await insertAll('k', [[3, 1, 20], [4, 2, 10], [5, 1, 10]]);
		const result = await ids(read);
		await db.exec('rollback');

		expect(result).to.deep.equal([1, 2, 5]);
	});

	it('an in-list whose values are equal under the index collation returns each staged row once', async () => {
		// 'a' and 'A' are distinct seek values, and both seek the same NOCASE index entries.
		await db.exec('create table n (id integer primary key, name text collate nocase) using isolated');
		await db.exec('create index n_name on n(name)');
		await insertAll('n', [[500, 'A'], ...Array.from({ length: 200 }, (_, i) => [i, `c${i}`])]);

		const staged = Array.from({ length: STAGED }, (_, i) => [1000 + i, i % 250 === 0 ? (i % 500 === 0 ? 'a' : 'A') : `s${i}`]);
		const { ids: result, overlayRows } = await stageThenRead('n', staged, `select id from n where name in ('a', 'A')`);
		await db.exec('rollback');

		expect(result).to.deep.equal([500, 1000, 1250, 1500, 1750]);
		expect(overlayRows, `the in-list read must seek the overlay (yielded ${overlayRows})`).to.be.at.most(SEEK_BUDGET);
	});

	it('a staged row moved off the read\'s key and back is read once, in its current form', async () => {
		await db.exec('create table t (id integer primary key, g integer, v text) using isolated');
		await db.exec('create index t_g on t(g)');
		await db.exec(`insert into t values (1, 5, 'one'), (2, 5, 'two'), (3, 9, 'three')`);
		const read = 'select id, v from t where g = 5';
		await expectPlanUses(read, 't_g');

		await db.exec('begin');
		await db.exec(`update t set g = 9 where id = 1`);
		await db.exec(`update t set g = 5, v = 'back' where id = 1`);
		await db.exec(`update t set g = 5 where id = 3`);
		await db.exec(`update t set g = 9 where id = 3`);
		const rows = await asyncIterableToArray(db.eval(read));
		await db.exec('rollback');

		expect(rows.map(r => [r.id, r.v]).sort((x, y) => (x[0] as number) - (y[0] as number))).to.deep.equal([[1, 'back'], [2, 'two']]);
	});
});
