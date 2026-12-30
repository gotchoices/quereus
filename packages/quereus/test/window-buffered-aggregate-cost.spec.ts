import { expect } from 'chai';
import { Database } from '../src/core/database.js';
import type { SqlValue } from '../src/common/types.js';

/**
 * The cost of windowed aggregates that collect their rows first, by counting calls
 * rather than by time, together with the values: a total carried from one row to the
 * next must be the total of that row's own frame. Every window here is ordered by an
 * expression, or not at all, so none takes the streaming path.
 */
describe('Cost of buffered window aggregates', () => {
	const ROWS = 200;
	let db: Database;
	let calls: number;
	let comparisons: number;

	before(async () => {
		db = new Database();
		db.createScalarFunction('counted', { numArgs: 1, deterministic: true }, (v: SqlValue) => {
			calls++;
			return v;
		});
		db.registerCollation('COUNTED', (a, b) => {
			comparisons++;
			return a < b ? -1 : a > b ? 1 : 0;
		});
		await db.exec('create table t (id integer primary key, g integer, v integer, k text)');
		const rows = Array.from({ length: ROWS }, (_x, i) => `(${i + 1}, ${i % 2}, ${valueOf(i + 1)}, 'same')`);
		await db.exec(`insert into t values ${rows.join(', ')}`);
	});

	after(async () => {
		await db.close();
	});

	beforeEach(() => {
		calls = 0;
		comparisons = 0;
	});

	/** Value of row `id`: repeats, and is not monotonic in `id`. */
	const valueOf = (id: number): number => (id * 37) % 11;
	const ids = Array.from({ length: ROWS }, (_x, i) => i + 1);

	async function resultsById(sql: string): Promise<Map<number, SqlValue>> {
		const out = new Map<number, SqlValue>();
		for await (const row of db.eval(sql)) out.set(Number(row.id), row.r as SqlValue);
		return out;
	}

	/** SUM over the ids `inFrame` accepts; NULL over none. */
	const sumOver = (inFrame: (id: number) => boolean): number | null => {
		const frame = ids.filter(inFrame);
		return frame.length === 0 ? null : frame.reduce((total, id) => total + valueOf(id), 0);
	};

	const FRAMES: ReadonlyArray<{ over: string; inFrame: (a: number, b: number) => boolean }> = [
		{ over: '()', inFrame: () => true },
		{ over: '(partition by g)', inFrame: (a, b) => a % 2 === b % 2 },
		{ over: '(order by id + 0)', inFrame: (a, b) => b <= a },
		{ over: '(partition by g order by id + 0)', inFrame: (a, b) => a % 2 === b % 2 && b <= a },
		{ over: '(order by id + 0 rows between unbounded preceding and 5 preceding)', inFrame: (a, b) => b <= a - 5 },
		{ over: '(order by id + 0 rows between unbounded preceding and 5 following)', inFrame: (a, b) => b <= a + 5 },
		{ over: '(order by id + 0 rows between 3 preceding and current row)', inFrame: (a, b) => b >= a - 3 && b <= a },
		{ over: '(order by id + 0 rows between current row and unbounded following)', inFrame: (a, b) => b >= a },
	];

	for (const { over, inFrame } of FRAMES) {
		it(`evaluates the argument at most once per row: over ${over}`, async () => {
			const got = await resultsById(`select id, sum(counted(v)) over ${over} as r from t`);
			expect(calls).to.be.greaterThan(0).and.at.most(ROWS);
			expect([...got.keys()].sort((a, b) => a - b)).to.deep.equal(ids);
			for (const id of ids) {
				expect(got.get(id), `row ${id}`).to.equal(sumOver(b => inFrame(id, b)));
			}
		});
	}

	it('counts zero rows in the empty frames before a growing frame begins', async () => {
		const got = await resultsById(
			'select id, count(v) over (order by id + 0 rows between unbounded preceding and 5 preceding) as r from t');
		expect(ids.map(id => got.get(id))).to.deep.equal(ids.map(id => Math.max(0, id - 5)));
	});

	it('carries the DISTINCT values inside a group and starts over in the next', async () => {
		const got = await resultsById(
			'select id, count(distinct v) over (partition by g order by id + 0) as r from t');
		for (const id of ids) {
			const frame = ids.filter(b => b % 2 === id % 2 && b <= id).map(valueOf);
			expect(got.get(id), `row ${id}`).to.equal(new Set(frame).size);
		}
	});

	for (const [f, over] of [
		['count(v)', '(order by k collate COUNTED)'],
		['last_value(v)', '(order by k collate COUNTED)'],
		['first_value(v)', '(order by k collate COUNTED range between current row and unbounded following)'],
	]) {
		it(`finds a group of ties in one pass: ${f} over ${over}`, async () => {
			const got = await resultsById(`select id, ${f} over ${over} as r from t`);
			// One pass to sort equal keys, one to find the ties; the walk per row took about 20,000.
			expect(comparisons).to.be.greaterThan(0).and.at.most(4 * ROWS);
			expect(new Set(got.values()).size, 'every tied row has the same frame').to.equal(1);
		});
	}
});
