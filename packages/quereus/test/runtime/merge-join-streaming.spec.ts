import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import type { SqlValue } from '../../src/common/types.js';
import { allRows, isDescendantOf, planRows } from '../plan/_helpers.js';

/**
 * The merge-join emitter reads its two inputs side by side: it pulls the right
 * input only as far as the left key it is currently matching, and stops pulling
 * the left input once the right input can no longer match anything.
 *
 * Both halves used to be absent. `emitMergeJoin` collected the whole right input
 * into an array before looking at a single left row, so a join whose left side
 * was empty — or covered only the first few keys — still read the right table end
 * to end (`bug-a-key-join-to-a-small-or-empty-table-reads-the-large-side-whole`:
 * 2000 rows read to return nothing).
 *
 * The counts come from `row_trace()`, which reports the rows each instruction
 * actually produced, so nothing above the scan can fake them. They are exact
 * equalities, not bounds — one row past the last needed one is the defect this
 * pins. Every case asserts the **plan** first: these numbers mean nothing unless
 * the plan is a merge join over the two index scans, and without that check a
 * plan change (to hash join, or to a per-row seek) would make them pass
 * vacuously.
 */
describe('merge join streams its inputs', () => {
	/** Large enough that "read it all" and "read what the left side needs" differ loudly. */
	const BIG_ROWS = 2000;

	const INNER = 'select s.id, b.v from small s join big b on b.id = s.id';
	const LEFT = 'select s.id, b.v from small s left join big b on b.id = s.id';

	let db: Database;

	afterEach(async () => {
		await db.close();
	});

	/**
	 * `small` holds `smallIds`, `big` holds ids 1..`bigRows` with `v = id * 10`.
	 * Cardinality feedback and auto-analyze are off so the plan depends only on
	 * this fixture, not on what ran earlier in the process.
	 */
	async function fixture(smallIds: number[], bigRows: number): Promise<void> {
		db = new Database();
		await db.exec('pragma cardinality_feedback = false');
		await db.exec('pragma auto_analyze = false');
		await db.exec('create table small (id integer primary key)');
		await db.exec('create table big (id integer primary key, v integer)');
		if (bigRows > 0) {
			const values = Array.from({ length: bigRows }, (_, i) => `(${i + 1}, ${(i + 1) * 10})`).join(', ');
			await db.exec(`insert into big values ${values}`);
		}
		if (smallIds.length > 0) {
			await db.exec(`insert into small values ${smallIds.map(id => `(${id})`).join(', ')}`);
		}
	}

	/**
	 * Fail unless `sql` plans as a merge join whose two inputs are the index scans
	 * of `small` and `big` — the shape every row count below is stated about.
	 */
	async function expectMergeJoinOverIndexScans(sql: string): Promise<void> {
		const rows = await planRows(db, sql);
		const join = rows.find(r => r.op === 'MERGEJOIN');
		expect(join, `${sql}\nplanned as ${rows.map(r => r.op).join(' / ')}`).to.not.be.undefined;
		for (const table of ['small', 'big']) {
			const scan = rows.find(r => r.op === 'INDEXSCAN' && r.detail.includes(` ${table} `));
			expect(scan, `${sql}: no index scan of ${table}`).to.not.be.undefined;
			expect(isDescendantOf(rows, scan!.id, join!.id), `${sql}: the ${table} scan is not under the merge join`)
				.to.equal(true);
		}
	}

	/** How many rows `operation` produced while running `sql`. */
	async function rowsProduced(db: Database, sql: string, operation: string): Promise<number> {
		for await (const row of db.eval(
			'select count(*) as n from row_trace(?) where operation = ?', [sql, operation]
		)) {
			return (row as { n: number }).n;
		}
		throw new Error('row_trace() produced no count row');
	}

	it('reads nothing from the right input when the left input is empty', async () => {
		await fixture([], BIG_ROWS);
		await expectMergeJoinOverIndexScans(INNER);

		expect(await allRows<Record<string, SqlValue>>(db, INNER)).to.deep.equal([]);
		expect(await rowsProduced(db, INNER, 'IndexScan(big)'), 'right side read for a join that returns nothing')
			.to.equal(0);
	});

	it('reads the right input only as far as the last left key', async () => {
		await fixture([1, 2, 3], BIG_ROWS);
		await expectMergeJoinOverIndexScans(INNER);

		expect(await allRows<Record<string, SqlValue>>(db, INNER))
			.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }, { id: 3, v: 30 }]);
		// Keys 1-3, plus the one lookahead row (key 4) that ends the last run.
		expect(await rowsProduced(db, INNER, 'IndexScan(big)')).to.equal(4);
	});

	it('stops pulling the left input once the right input is exhausted, for an inner join', async () => {
		await fixture([1, 2, 3, 4, 5], 1);
		await expectMergeJoinOverIndexScans(INNER);

		expect(await allRows<Record<string, SqlValue>>(db, INNER)).to.deep.equal([{ id: 1, v: 10 }]);
		// Left key 1 matches and exhausts the right input; left key 2 finds the run
		// gone and ends the join. Keys 3-5 are never read.
		expect(await rowsProduced(db, INNER, 'IndexScan(small)')).to.equal(2);
	});

	it('keeps draining the left input for a left join, whose unmatched rows are output', async () => {
		// The contrast that keeps the early stop honest: it is sound only for the
		// join types that emit nothing for an unmatched left row.
		await fixture([1, 2, 3, 4, 5], 1);
		await expectMergeJoinOverIndexScans(LEFT);

		expect(await allRows<Record<string, SqlValue>>(db, LEFT)).to.deep.equal([
			{ id: 1, v: 10 },
			{ id: 2, v: null },
			{ id: 3, v: null },
			{ id: 4, v: null },
			{ id: 5, v: null },
		]);
		expect(await rowsProduced(db, LEFT, 'IndexScan(small)')).to.equal(5);
	});
});
