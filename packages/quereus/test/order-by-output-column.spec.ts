import { expect } from 'chai';
import { Database } from '../src/index.js';
import type { SqlValue } from '../src/common/types.js';

/**
 * ORDER BY names an output column while another key is a column that is not selected.
 * The results for deterministic items are in test/logic/28.2-orderby-expression-extras.sqllogic;
 * these cases need an application function or bound parameters.
 */
describe('ORDER BY an output column beside an unselected one', () => {
	let db: Database;

	beforeEach(async () => {
		db = new Database();
		await db.exec('create table t (id integer primary key, c integer)');
		await db.exec('insert into t values (1, 0), (2, 0), (3, 0)');
	});

	afterEach(async () => {
		await db.close();
	});

	const collect = async (sql: string, params?: SqlValue[]): Promise<Record<string, SqlValue>[]> => {
		const rows: Record<string, SqlValue>[] = [];
		for await (const row of db.eval(sql, params)) rows.push(row);
		return rows;
	};

	it('computes a non-deterministic item once for each row and sorts by the value it returns', async () => {
		// Falling values: a second computation for the sort would give other values and another order.
		let next = 100;
		db.createScalarFunction('falling', { numArgs: 0, deterministic: false }, () => next--);

		expect(await collect('select falling() as r from t order by r, c')).to.deep.equal([{ r: 98 }, { r: 99 }, { r: 100 }]);
		expect(next).to.equal(97);
	});

	it('gives a ? in a sort key its own value when the select list has an unaliased ?', async () => {
		// Above the projection (id is selected), below it (id is not), and with a window.
		expect(await collect('select ?, id from t order by id * ?', [7, -1])).to.deep.equal([
			{ '?': 7, id: 3 }, { '?': 7, id: 2 }, { '?': 7, id: 1 },
		]);
		expect(await collect('select ?, -id as n from t order by c, id * ?', [7, -1])).to.deep.equal([
			{ '?': 7, n: -3 }, { '?': 7, n: -2 }, { '?': 7, n: -1 },
		]);
		expect(await collect('select ?, row_number() over (order by id) as n from t order by id * ?', [7, -1])).to.deep.equal([
			{ '?': 7, n: 3 }, { '?': 7, n: 2 }, { '?': 7, n: 1 },
		]);
	});

	it('gives a parameter its own value when a subquery in from has a column of the same name', async () => {
		expect(await collect('select id * ? as n from (select ?, id from t) d where id > ? order by id * ?', [10, 7, 1, -1]))
			.to.deep.equal([{ n: 30 }, { n: 20 }]);
	});
});
