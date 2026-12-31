/**
 * Tests for the per-execution work limit (`StatementOptions.workLimit`, runtime/work-limit.ts,
 * docs/runtime-work-limit.md): a statement that processes more rows than the limit fails at that
 * row, wherever the rows are processed, without needing a timer or a result row to be pulled.
 * Statements the engine runs on its behalf count too.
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

	it('does not count a committed read against the statement it runs beside', async () => {
		// Reading the 200 rows costs 400, so the parked statement has no room for the other's rows.
		const parked = db.eval('select id from T', undefined, { workLimit: 450 });
		let rows = (await parked.next()).done ? 0 : 1;
		const read = await db.get('select count(*) as n from T', undefined, { readConcurrency: 'committed' });
		expect(read).to.deep.equal({ n: 200 });
		for await (const _row of parked) rows++;
		expect(rows).to.equal(200);
	});

	it('does not limit the statement that follows a stopped one', async () => {
		await stopped('select count(*) from T', 50);
		expect(await db.get('select count(*) as n from T')).to.deep.equal({ n: 200 });
	});
});

describe('work limit on statements the engine issues', () => {
	const pairsView = 'create materialized view M as select a.id as aid, b.id as bid from A a cross join B b';
	const pairsAssertion = 'create assertion pairs check (not exists (select 1 from B x cross join B y where x.v + y.v < 0))';
	const cascadeSetup = `
		create table P (id integer primary key);
		create table C (id integer primary key, p integer references P(id) on delete cascade);
		insert into P values (1);
		insert into C select value, 1 from generate_series(1, 20000);
	`;
	const countB = 'select count(*) as n from B';
	const userObjects = `select name from schema() where type <> 'function' order by name`;

	let db: Database;

	beforeEach(async () => {
		db = new Database();
		await db.exec(`
			create table A (id integer primary key);
			create table B (id integer primary key, v integer);
			insert into A select value from generate_series(1, 300);
			insert into B select value, value % 7 from generate_series(1, 300);
		`);
	});

	afterEach(async () => {
		await db.close();
	});

	async function all(sql: string): Promise<Record<string, SqlValue>[]> {
		const rows: Record<string, SqlValue>[] = [];
		for await (const row of db.eval(sql)) rows.push(row);
		return rows;
	}

	async function expectStopped(sql: string, workLimit: number): Promise<void> {
		const error = await db.exec(sql, undefined, { workLimit }).then(() => undefined, (e: unknown) => e);
		expect(error, `${sql}: ${String(error)}`).to.be.instanceOf(WorkLimitError);
		expect((error as WorkLimitError).limit).to.equal(workLimit);
	}

	// `state` is read after the statement was stopped, and shows that it left nothing behind.
	for (const { title, setup, sql, workLimit, state, expected } of [
		{
			title: 'a cascading delete', setup: cascadeSetup, workLimit: 100,
			sql: 'delete from P where id = 1',
			state: 'select (select count(*) from P) as p, (select count(*) from C) as c', expected: [{ p: 1, c: 20_000 }],
		},
		{
			title: 'the fill of a new materialized view', setup: '', workLimit: 1_000,
			sql: pairsView,
			state: userObjects, expected: [{ name: 'A' }, { name: 'B' }],
		},
		{
			title: 'the check of existing rows by alter table', setup: '', workLimit: 100,
			sql: 'alter table B add constraint nonneg check (v >= 0)',
			state: `select count(*) as n from check_constraint_info('B')`, expected: [{ n: 0 }],
		},
		{
			title: 'an assertion checked by the implicit commit', setup: pairsAssertion, workLimit: 1_000,
			sql: 'insert into B values (1001, 1)',
			state: countB, expected: [{ n: 300 }],
		},
		{
			title: 'an assertion checked by an explicit commit', workLimit: 1_000,
			setup: `${pairsAssertion}; begin; insert into B values (1001, 1)`,
			sql: 'commit',
			state: countB, expected: [{ n: 300 }],
		},
		{
			title: 'the upkeep of a materialized view', setup: pairsView, workLimit: 100,
			sql: 'insert into B values (1001, 1)',
			state: 'select (select count(*) from B) as b, (select count(*) from M) as m', expected: [{ b: 300, m: 90_000 }],
		},
		{
			title: 'the SQL given to execution_trace()', setup: '', workLimit: 1_000,
			sql: `select count(*) from execution_trace('select count(*) from generate_series(1, 400000)')`,
			state: countB, expected: [{ n: 300 }],
		},
		{
			title: 'a step of apply schema', workLimit: 1_000,
			setup: `declare schema main {
				table A (id integer primary key);
				table B (id integer primary key, v integer);
				table Extra (id integer primary key);
				materialized view M as select a.id as aid, b.id as bid from A a cross join B b;
			}`,
			sql: 'apply schema main',
			state: userObjects, expected: [{ name: 'A' }, { name: 'B' }],
		},
	]) {
		it(`stops and undoes ${title}`, async () => {
			await db.exec(setup);
			await expectStopped(sql, workLimit);
			expect(await all(state)).to.deep.equal(expected);
			expect(db.getAutocommit()).to.equal(true);
		});
	}

	it('restores the schema whatever apply schema has spent', async () => {
		// The second view passes the limit; taking the first back re-derives its 300 rows.
		await db.exec(`
			create materialized view V as select id, v from B;
			create materialized view W as select id, v from B;
			declare schema main {
				table A (id integer primary key);
				table B (id integer primary key, v integer);
				materialized view V as select id, v + 1 as v from B;
				materialized view W as select id, v from B where (select count(*) from A x cross join B y) > 0;
			}
		`);
		const definitions = `select name, sql from schema() where type <> 'function' order by name`;
		const before = await all(definitions);
		await expectStopped('apply schema main', 5_000);
		expect(await all(definitions)).to.deep.equal(before);
		expect(await all('select id, v from V order by id')).to.deep.equal(await all('select id, v from B order by id'));
	});

	it('completes a cascade the limit has room for', async () => {
		await db.exec(cascadeSetup);
		// Measured at 100,004 rows: five for each of the 20,000 children.
		await db.exec('delete from P where id = 1', undefined, { workLimit: 150_000 });
		expect(await all('select count(*) as n from C')).to.deep.equal([{ n: 0 }]);
	});

	// Inside a transaction, so that only the statement's own undo can take the rows back. Every limit
	// up to the statement's cost, because the limit can pass at any point: in the write, on a row the
	// write has just yielded, or in what reads its `returning` after it has finished.
	for (const [title, sql] of [
		['insert', 'insert into D select value from generate_series(1, 10)'],
		['insert or fail', 'insert or fail into D select value from generate_series(1, 10)'],
		['insert … returning through a view', 'insert into V select value from generate_series(1, 10) returning id'],
		['with clause that writes', `with w as (insert into D select value from generate_series(1, 10) returning id)
			select count(*) from w cross join generate_series(1, 3) g`],
	]) {
		it(`undoes a stopped ${title} wherever the limit passes`, async () => {
			await db.exec(`
				create table D (id integer primary key);
				create view V as select id from D;
				create materialized view Counts as select count(*) as n from D where id > 0;
				begin;
			`);
			const rows = 'select (select count(*) from D) as d, (select n from Counts) as counted';
			let limit = 0;
			let error: unknown;
			do {
				error = await db.exec(sql, undefined, { workLimit: ++limit }).then(() => undefined, (e: unknown) => e);
				if (error) expect(error, String(error)).to.be.instanceOf(WorkLimitError);
				const written = error ? 0 : 10;
				expect(await all(rows), `limit ${limit}`).to.deep.equal([{ d: written, counted: written }]);
			} while (error);
			expect(limit).to.be.greaterThan(10);
			await db.exec('rollback');
		});
	}
});
