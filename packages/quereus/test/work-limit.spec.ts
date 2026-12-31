/**
 * Tests for the per-execution work limit (`StatementOptions.workLimit`, runtime/work-limit.ts,
 * docs/runtime.md § Work limit): a statement that processes more rows than the limit fails at that
 * row, wherever the rows are processed, without needing a timer or a result row to be pulled.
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
		const rows: Record<string, SqlValue>[] = [];
		for await (const row of db.eval(sql, undefined, { workLimit })) rows.push(row);
		return rows;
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

	// Each limit is above what reading the 200 rows of T costs, unless the read is the case itself,
	// so the case trips on the work it names.
	const keyed = '(select id, v, 1 as k from T)';
	const keyedInOrder = '(select id, v, 1 as k from T order by k)';
	for (const [route, workLimit, sql] of [
		['a full scan under an aggregate that returns one row', 150,
			'select count(*) as n from T'],
		['a subquery run once per row', 2_000,
			'select (select max(b.id) from T b where b.id + a.id < 100) as n from T a'],
		['a recursive CTE with no end', 150,
			'with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) as n from c'],
		['a folded constant relation', 150,
			'select n from (select count(*) as n from generate_series(1, 300000))'],
		['a constant subquery inside a filter', 2_000,
			'select id from T where 5 in (select 1 from generate_series(1, 300000))'],
		['a hash join that rejects every pair', 5_000,
			`select count(*) as n from ${keyed} a join ${keyed} b on a.k = b.k and a.id + b.id < 0`],
		['a merge join that rejects every pair', 5_000,
			`select count(*) as n from ${keyedInOrder} a join ${keyedInOrder} b on a.k = b.k and a.id + b.id < 0`],
		['a right join that rejects every pair', 5_000,
			'select count(*) as n from T a right join T b on a.id + b.id < 0'],
		['a window frame added up again for each row', 5_000,
			'select sum(v) over (order by id rows between current row and unbounded following) as n from T'],
		['a search for the bounds of a RANGE frame', 5_000,
			'select first_value(v) over (order by v range between 1 preceding and 1 following) as n from T'],
		['a sliding ROWS frame that cannot take rows out again', 5_000,
			'select max(v) over (order by id rows between 1000 preceding and 1000 following) as n from T'],
		['a sliding RANGE frame', 5_000,
			'select last_value(v) over (order by id range between 1000 preceding and 1000 following) as n from T'],
	] as const) {
		it(`stops ${route}`, async () => {
			const error = await stopped(sql, workLimit);
			expect(error.limit).to.equal(workLimit);
		});
	}

	it('does not count the elements of a JSON array as rows', async () => {
		await db.exec(`
			create table J (id integer primary key, j json);
			insert into J select value, '[${Array.from({ length: 100 }, (_, i) => i).join()}]' from generate_series(1, 50);
		`);
		expect(await all('select (select b.j from J b where b.id = a.id) as j from J a', 1_000)).to.have.length(50);
	});

	it('rolls back a write it stops', async () => {
		await stopped('insert into T select value + 1000, 0 from generate_series(1, 1000)', 100);
		expect(await all('select count(*) as n from T', 10_000)).to.deep.equal([{ n: 200 }]);
	});

	it('limits db.get, db.exec and a prepared statement too', async () => {
		const sql = 'select count(*) from generate_series(1, 100000)';
		const options = { workLimit: 50 };
		const stmt = db.prepare(sql);
		try {
			for (const run of [
				() => db.get(sql, undefined, options),
				() => db.exec(sql, undefined, options),
				() => stmt.get(undefined, options),
				() => stmt.run(undefined, options),
			]) {
				const error = await run().then(() => undefined, (e: unknown) => e);
				expect(error, String(run)).to.be.instanceOf(WorkLimitError);
			}
		} finally {
			await stmt.finalize();
		}
	});

	it('starts each execution with the whole limit', async () => {
		const stmt = db.prepare('select count(*) as n from T');
		try {
			for (let i = 0; i < 3; i++) {
				expect(await stmt.get(undefined, { workLimit: 450 })).to.deep.equal({ n: 200 });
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
});
