/**
 * A join reordering must not permute the statement's result columns.
 *
 * Five optimizer sites exchange a join's two inputs, and a `JoinNode`'s output
 * attributes are strictly left++right — so a swap moves every column's POSITION
 * while keeping its attribute id. Three consumers bind by position: the result
 * columns of a bare `select *` (whose identity projection the builder elides, so
 * the join IS the output relation), `insert ... select` (source columns map onto
 * target columns positionally), and set-operation branches. OPT-065 is the
 * invariant that each permuting site restores the written order above itself.
 *
 * These are engine-level assertions on the OBSERVED result — the contract — not
 * on the plan shape that delivers it; `test/plan/` owns plan shape, and
 * `test/optimizer/hash-join-side-swap.spec.ts` owns the physical join's internal
 * advertised-order invariant.
 *
 * Every shape runs more than once on purpose. The row-count estimates that decide
 * a swap are not warm on the first plan of a fresh database, so a single
 * execution passes even with the defect present and the permutation shows up from
 * the second execution onward.
 */

import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import type { SqlValue } from '../../src/common/types.js';

const RUNS = 4;

/** The result column order of one execution, as the statement publishes it. */
async function columnOrder(db: Database, sql: string): Promise<string[]> {
	let keys: string[] | undefined;
	for await (const row of db.eval(sql)) {
		keys ??= Object.keys(row);
	}
	expect(keys, `expected at least one row from: ${sql}`).to.not.equal(undefined);
	return keys!;
}

/**
 * Assert `sql` publishes `expected` on every one of `RUNS` consecutive executions.
 * The repeat is the test: run 1 plans cold, later runs plan against warm estimates.
 */
async function expectStableColumnOrder(
	db: Database,
	sql: string,
	expected: readonly string[],
): Promise<void> {
	for (let run = 1; run <= RUNS; run++) {
		const actual = await columnOrder(db, sql);
		expect(actual, `run ${run} of: ${sql}`).to.deep.equal([...expected]);
	}
}

async function collect(db: Database, sql: string): Promise<Record<string, SqlValue>[]> {
	const rows: Record<string, SqlValue>[] = [];
	for await (const row of db.eval(sql)) rows.push(row);
	return rows;
}

const seq = (n: number, row: (k: number) => string): string =>
	Array.from({ length: n }, (_, i) => row(i + 1)).join(', ');

describe('join reordering preserves result column order', () => {
	let db: Database;

	beforeEach(async () => {
		db = new Database();
	});

	afterEach(async () => {
		await db.close();
	});

	it('keeps the written order across a commuted cross join', async () => {
		// 40 x 1: the greedy commute puts the single-row side on the left.
		await db.exec('create table big (b1 integer primary key, b2 integer)');
		await db.exec('create table small (s1 integer primary key, s2 integer)');
		await db.exec(`insert into big values ${seq(40, k => `(${k}, ${100 + k})`)}`);
		await db.exec('insert into small values (1, 10)');

		await expectStableColumnOrder(db, 'select * from big cross join small',
			['b1', 'b2', 's1', 's2']);
	});

	it('keeps the written order across a mirrored index-nested-loop join', async () => {
		// 40 x 1 over the right side's primary key: the mirror drives from `few` and
		// seeks into `many`, exchanging the sides.
		await db.exec('create table many (m1 integer, mk integer primary key)');
		await db.exec('create table few (f1 integer, fk integer primary key)');
		await db.exec(`insert into many values ${seq(40, k => `(${200 + k}, ${k})`)}`);
		await db.exec('insert into few values (7, 1)');

		await expectStableColumnOrder(db, 'select * from many inner join few on mk = fk',
			['m1', 'mk', 'f1', 'fk']);
	});

	it('keeps the written order across a hash join build/probe swap', async () => {
		// 4 x 8 is the cost shape from hash-join-side-swap.spec.ts: hash beats the
		// nested loop and the logical left is the smaller input, so the smaller side
		// becomes the hash build side and the emitted layout is probe-then-build.
		// Both sides report the un-analyzed sentinel without ANALYZE, which makes
		// `leftRows < rightRows` false and leaves the swap dormant.
		await db.exec('create table hsmall (hs_k integer primary key, hs_v integer)');
		await db.exec('create table hbig (hb_id integer primary key, hb_k integer, hb_v integer)');
		await db.exec('insert into hsmall values (1,10),(2,20),(3,30),(4,40)');
		await db.exec(`insert into hbig values ${seq(8, k => `(${k}, ${(k % 4) + 1}, ${k * 7})`)}`);
		for await (const _ of db.eval('analyze')) { /* consume */ }

		await expectStableColumnOrder(db, 'select * from hsmall join hbig on hb_k = hs_k',
			['hs_k', 'hs_v', 'hb_id', 'hb_k', 'hb_v']);
	});

	it('keeps the written order across a three-table join spine', async () => {
		// 30 / 10 / 1 on a chain predicate — the shape QuickPick enumerates. It may
		// decline to replace the plan at these costs (its 10%-cheaper gate), so this
		// pins the CONTRACT for a reordered spine rather than asserting which rule
		// fired; the greedy commute and the physical selection reach the same spine.
		await db.exec('create table sp1 (a1 integer, k1 integer primary key)');
		await db.exec('create table sp2 (b1 integer, k2 integer primary key)');
		await db.exec('create table sp3 (c1 integer, k3 integer primary key)');
		await db.exec(`insert into sp1 values ${seq(30, k => `(${300 + k}, ${k})`)}`);
		await db.exec(`insert into sp2 values ${seq(10, k => `(${400 + k}, ${k})`)}`);
		await db.exec('insert into sp3 values (500, 1)');
		for await (const _ of db.eval('analyze')) { /* consume */ }

		await expectStableColumnOrder(db,
			'select * from sp1 join sp2 on k1 = k2 join sp3 on k2 = k3',
			['a1', 'k1', 'b1', 'k2', 'c1', 'k3']);
	});

	it('aligns a set-operation branch whose join commutes with one whose does not', async () => {
		// The third positional consumer named by OPT-065, and the one with its own
		// runtime path: `emitSetOperation` yields each branch's rows verbatim, so the
		// branches align by column POSITION. Branch 1 projects `b2 + 0`, which the
		// builder cannot elide, so it publishes the written order whatever its join
		// does; branch 2 is a bare `select *` over the same commuting join. A permuted
		// branch 2 therefore lands `small`'s values under `big`'s column names —
		// pre-fix, half the rows read `{b1: 7, b2: 10, s1: <big.b1>, s2: <big.b2>}`.
		await db.exec('create table big (b1 integer primary key, b2 integer)');
		await db.exec('create table small (s1 integer primary key, s2 integer)');
		await db.exec(`insert into big values ${seq(40, k => `(${k}, ${100 + k})`)}`);
		await db.exec('insert into small values (7, 10)');
		for await (const _ of db.eval('analyze')) { /* consume */ }

		const rows = await collect(db, `select b1, b2 + 0 as b2, s1, s2 from big cross join small
			union all
			select * from big cross join small`);

		expect(rows, 'both branches, 40 rows each').to.have.lengthOf(80);
		// `small` holds one row, so every output row must carry it in the last two
		// columns — on either side of the union.
		const misaligned = rows.filter(r => r.s1 !== 7 || r.s2 !== 10);
		expect(misaligned, `rows whose small-side columns hold big-side values: ${
			JSON.stringify(misaligned.slice(0, 2))}`).to.have.lengthOf(0);
	});

	it('writes insert ... select * into the columns the source order names', async () => {
		// The data-corruption face of the same defect: `insert ... select` maps source
		// columns onto target columns positionally, so a permuted source writes every
		// value into the wrong column. A column-order assertion on a `select` cannot
		// see this.
		await db.exec('create table big (b1 integer primary key, b2 integer)');
		await db.exec('create table small (s1 integer primary key, s2 integer)');
		await db.exec('create table dst (x integer, y integer, z integer, w integer)');
		await db.exec(`insert into big values ${seq(40, k => `(${k}, ${100 + k})`)}`);
		await db.exec('insert into small values (1, 10)');
		for await (const _ of db.eval('analyze')) { /* consume */ }

		await db.exec('insert into dst select * from big inner join small on b1 = s1');

		const rows = await collect(db, 'select x, y, z, w from dst');
		expect(rows, 'one matching pair').to.have.lengthOf(1);
		// big = (1, 101), small = (1, 10) — so x,y take big's columns and z,w small's.
		expect(rows[0]).to.deep.equal({ x: 1, y: 101, z: 1, w: 10 });
	});
});
