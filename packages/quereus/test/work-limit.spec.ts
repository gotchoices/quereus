/**
 * Tests for the per-execution work limit (`StatementOptions.workLimit`, runtime/work-limit.ts):
 * a statement whose operators produce more rows between them than the limit fails at that row,
 * wherever the rows are produced, without needing a timer or a result row to be pulled.
 */

import { expect } from 'chai';
import { Database, WorkLimitError, QuereusError } from '../src/index.js';
import type { SqlValue } from '../src/common/types.js';

describe('statement work limit', () => {
	let db: Database;

	beforeEach(async () => {
		db = new Database();
		await db.exec(`
			create table T (id integer primary key, v integer);
			insert into T select value, value % 7 from generate_series(1, 200);
		`);
	});

	afterEach(async () => {
		await db.close();
	});

	async function all(sql: string, workLimit: number): Promise<Record<string, SqlValue>[]> {
		const stmt = db.prepare(sql);
		try {
			const rows: Record<string, SqlValue>[] = [];
			for await (const row of stmt.all(undefined, { workLimit })) rows.push(row);
			return rows;
		} finally {
			await stmt.finalize();
		}
	}

	async function stopped(sql: string, workLimit: number): Promise<WorkLimitError> {
		try {
			await all(sql, workLimit);
		} catch (error) {
			expect(error, String(error)).to.be.instanceOf(WorkLimitError);
			return error as WorkLimitError;
		}
		throw new Error(`expected the work limit to stop: ${sql}`);
	}

	it('lets a statement within its limit run as usual', async () => {
		expect(await all('select count(*) as n from T where v = 3', 10_000)).to.deep.equal([{ n: 29 }]);
	});

	for (const [route, sql] of [
		['a full scan under an aggregate that returns one row', 'select count(*) as n from T'],
		['a table-valued function', 'select count(*) as n from generate_series(1, 100000000)'],
		['a cross join', 'select count(*) as n from T a cross join T b cross join T c'],
		['a recursive CTE with no end', 'with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) as n from c'],
		['a sort', 'select id from T order by v, id desc'],
		['a folded constant aggregate over a huge series', 'select n from (select count(*) as n from generate_series(1, 1000000000))'],
		['a folded constant cross join', 'select count(*) as n from generate_series(1, 100000) a cross join generate_series(1, 100000) b'],
		['a correlated subquery', 'select (select count(*) from T b where b.v = a.v) as n from T a'],
	] as const) {
		it(`stops ${route}`, async () => {
			const error = await stopped(sql, 150);
			expect(error.limit).to.equal(150);
			expect(error).to.be.instanceOf(QuereusError);
		});
	}

	it('stops a runaway statement promptly, without a timer', async () => {
		const started = Date.now();
		await stopped('select count(*) as n from generate_series(1, 1000000000)', 10_000);
		expect(Date.now() - started).to.be.below(5_000);
	});

	it('rolls back a write it stops', async () => {
		await stopped('insert into T select value + 1000, 0 from generate_series(1, 1000)', 100);
		expect(await all('select count(*) as n from T', 10_000)).to.deep.equal([{ n: 200 }]);
	});

	it('limits db.eval, db.get and db.exec too', async () => {
		let error: unknown;
		try {
			for await (const _row of db.eval('select count(*) from generate_series(1, 100000)', undefined, { workLimit: 50 })) { /* drain */ }
		} catch (e) { error = e; }
		expect(error).to.be.instanceOf(WorkLimitError);
		error = await db.get('select count(*) from generate_series(1, 100000)', undefined, { workLimit: 50 }).catch((e: unknown) => e);
		expect(error).to.be.instanceOf(WorkLimitError);
		error = await db.exec('insert into T select value + 5000, 0 from generate_series(1, 1000)', undefined, { workLimit: 50 }).catch((e: unknown) => e);
		expect(error).to.be.instanceOf(WorkLimitError);
	});

	it('starts each execution with the whole limit', async () => {
		const stmt = db.prepare('select count(*) as n from T');
		try {
			for (let i = 0; i < 3; i++) {
				const rows: unknown[] = [];
				for await (const row of stmt.all(undefined, { workLimit: 450 })) rows.push(row);
				expect(rows).to.deep.equal([{ n: 200 }]);
			}
		} finally {
			await stmt.finalize();
		}
	});

	it('refuses a limit that is not a positive integer', async () => {
		for (const workLimit of [0, -1, 1.5, Number.NaN]) {
			let error: unknown;
			try { await all('select 1', workLimit); } catch (e) { error = e; }
			expect(error, String(workLimit)).to.be.instanceOf(QuereusError);
			expect(error).not.to.be.instanceOf(WorkLimitError);
		}
	});

	it('changes nothing without a limit', async () => {
		const rows: unknown[] = [];
		for await (const row of db.eval('select count(*) as n from T a cross join T b')) rows.push(row);
		expect(rows).to.deep.equal([{ n: 40_000 }]);
	});
});
