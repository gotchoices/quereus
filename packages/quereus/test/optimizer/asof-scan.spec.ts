import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import { DEFAULT_TUNING } from '../../src/planner/optimizer.js';

interface PlanRow { node_type: string; op: string; detail: string; properties: string | null; physical: string | null }

interface MonotonicOnEntry { attrId: number; strict: boolean; direction: 'asc' | 'desc' }
interface PhysicalProps {
	monotonicOn?: MonotonicOnEntry[];
	ordering?: { column: number; desc: boolean }[];
}

interface AsofProps {
	outer: boolean;
	strict: boolean;
	direction: 'asc' | 'desc';
	strategy: 'hash' | 'merge';
	matchAttr: { left: number; right: number };
	partitionAttrs: { left: number; right: number }[];
	rightOutputColumnIndices?: number[];
}

async function getPlanRows(db: Database, sql: string): Promise<PlanRow[]> {
	const rows: PlanRow[] = [];
	for await (const r of db.eval(
		"SELECT node_type, op, detail, properties, physical FROM query_plan(?)", [sql],
	)) {
		rows.push(r as unknown as PlanRow);
	}
	return rows;
}

function findOp(rows: PlanRow[], op: string): PlanRow | undefined {
	return rows.find(r => r.op === op);
}

function asofPropsOf(rows: PlanRow[]): AsofProps | undefined {
	const row = findOp(rows, 'ASOFSCAN');
	if (!row || !row.properties) return undefined;
	return JSON.parse(row.properties) as AsofProps;
}

interface IdBid { id: number; bid: number | null }

async function collectRows(db: Database, sql: string): Promise<IdBid[]> {
	const out: IdBid[] = [];
	for await (const r of db.eval(sql)) {
		out.push(r as unknown as IdBid);
	}
	return out;
}

function physicalOf(rows: PlanRow[], op: string): PhysicalProps | undefined {
	const row = findOp(rows, op);
	if (!row || !row.physical) return undefined;
	return JSON.parse(row.physical) as PhysicalProps;
}

/**
 * Run `sql` once under each asof strategy and return both row sets for comparison.
 *
 * Asserts the merge leg really planned a merge: the rewrite is fragile (an extra
 * predicate in the lateral body declines it outright), so without this check a
 * shape that stops being recognized leaves both legs on hash and the comparison
 * passes while covering nothing.
 */
async function rowsUnderBothStrategies(db: Database, sql: string): Promise<{ hash: IdBid[]; merge: IdBid[] }> {
	db.optimizer.updateTuning(DEFAULT_TUNING);
	const hash = await collectRows(db, sql);

	db.optimizer.updateTuning({ ...DEFAULT_TUNING, asof: { mergeRowThreshold: 0 } });
	expect(asofPropsOf(await getPlanRows(db, sql))?.strategy, 'merge leg planned a merge asof scan').to.equal('merge');
	const merge = await collectRows(db, sql);

	return { hash, merge };
}

describe('AsofScan rule (lateral-top-1 → AsofScanNode)', () => {
	let db: Database;

	beforeEach(async () => {
		db = new Database();
		// Trades + quotes — quotes has (symbol, ts) PK so the memory module
		// advertises monotonicOn(symbol) on the leading PK column for full scan,
		// but the asof match is on `ts`, so we rely on a single-column ordering.
		await db.exec("CREATE TABLE trades (id INTEGER PRIMARY KEY, symbol TEXT, ts INTEGER) USING memory");
		await db.exec("CREATE TABLE quotes (ts INTEGER PRIMARY KEY, symbol TEXT, bid REAL, ask REAL) USING memory");
		await db.exec("INSERT INTO trades VALUES (1,'A',100),(2,'A',200),(3,'B',150)");
		await db.exec("INSERT INTO quotes VALUES (50,'A',1.0,1.1),(150,'A',1.5,1.6),(180,'B',2.0,2.1),(250,'A',2.5,2.6)");
	});
	afterEach(async () => { await db.close(); });

	it('recognizes a simple non-strict left lateral-top-1 with no partition', async () => {
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.ts <= t.ts order by q.ts desc limit 1
		) q on true`;
		const rows = await getPlanRows(db, sql);
		const asof = asofPropsOf(rows);
		expect(asof, 'AsofScan node present').to.not.equal(undefined);
		expect(asof!.outer).to.equal(true);
		expect(asof!.strict).to.equal(false);
		expect(asof!.direction).to.equal('desc');
		expect(asof!.partitionAttrs).to.be.an('array').with.lengthOf(0);
		// Default strategy is 'hash' — the right's estimated row count is below
		// the default mergeRowThreshold (10000), so asof-strategy-select bails.
		expect(asof!.strategy).to.equal('hash');
	});

	it('recognizes the ASC variant (q.ts >= t.ts order by q.ts asc) — earliest right ≥ left', async () => {
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts >= t.ts order by q.ts asc limit 1
		) q on true`;
		const rows = await getPlanRows(db, sql);
		const asof = asofPropsOf(rows);
		expect(asof, 'AsofScan node present').to.not.equal(undefined);
		expect(asof!.direction).to.equal('asc');
		expect(asof!.strict).to.equal(false);
		expect(asof!.partitionAttrs).to.be.an('array').with.lengthOf(1);
	});

	it('recognizes the strict ASC variant (q.ts > t.ts order by q.ts asc)', async () => {
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts > t.ts order by q.ts asc limit 1
		) q on true`;
		const rows = await getPlanRows(db, sql);
		const asof = asofPropsOf(rows);
		expect(asof, 'AsofScan node present').to.not.equal(undefined);
		expect(asof!.direction).to.equal('asc');
		expect(asof!.strict).to.equal(true);
	});

	it('does not fire when sort direction disagrees with the predicate (q.ts <= t.ts but order by asc)', async () => {
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts <= t.ts order by q.ts asc limit 1
		) q on true`;
		const rows = await getPlanRows(db, sql);
		expect(findOp(rows, 'ASOFSCAN'), 'no asof scan when sort/predicate directions disagree').to.equal(undefined);
	});

	it('does not fire when sort direction disagrees with the predicate (q.ts >= t.ts but order by desc)', async () => {
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts >= t.ts order by q.ts desc limit 1
		) q on true`;
		const rows = await getPlanRows(db, sql);
		expect(findOp(rows, 'ASOFSCAN'), 'no asof scan when sort/predicate directions disagree').to.equal(undefined);
	});

	it('recognizes a partitioned non-strict left lateral-top-1', async () => {
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts <= t.ts order by q.ts desc limit 1
		) q on true`;
		const rows = await getPlanRows(db, sql);
		const asof = asofPropsOf(rows);
		expect(asof, 'AsofScan node present').to.not.equal(undefined);
		expect(asof!.outer).to.equal(true);
		expect(asof!.strict).to.equal(false);
		expect(asof!.partitionAttrs).to.be.an('array').with.lengthOf(1);
	});

	it('recognizes the strict variant (q.ts < t.ts)', async () => {
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts < t.ts order by q.ts desc limit 1
		) q on true`;
		const rows = await getPlanRows(db, sql);
		const asof = asofPropsOf(rows);
		expect(asof, 'AsofScan node present').to.not.equal(undefined);
		expect(asof!.strict).to.equal(true);
	});

	it('recognizes inner cross join lateral as outer=false', async () => {
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t cross join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts <= t.ts order by q.ts desc limit 1
		) q`;
		const rows = await getPlanRows(db, sql);
		const asof = asofPropsOf(rows);
		expect(asof, 'AsofScan node present').to.not.equal(undefined);
		expect(asof!.outer).to.equal(false);
	});

	it('does not fire on LIMIT 2', async () => {
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts <= t.ts order by q.ts desc limit 2
		) q on true`;
		const rows = await getPlanRows(db, sql);
		expect(findOp(rows, 'ASOFSCAN'), 'no asof scan').to.equal(undefined);
	});

	it('does not fire on LIMIT 1 OFFSET 1', async () => {
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts <= t.ts order by q.ts desc limit 1 offset 1
		) q on true`;
		const rows = await getPlanRows(db, sql);
		expect(findOp(rows, 'ASOFSCAN'), 'no asof scan with offset').to.equal(undefined);
	});

	it('does not fire on a non-trivial sort key (q.ts + 1)', async () => {
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts <= t.ts order by q.ts + 1 desc limit 1
		) q on true`;
		const rows = await getPlanRows(db, sql);
		expect(findOp(rows, 'ASOFSCAN'), 'no asof scan with non-trivial sort').to.equal(undefined);
	});

	it('does not fire when an extra unrelated predicate appears', async () => {
		// Add a non-correlated scalar predicate that won't push down trivially.
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts <= t.ts and q.bid > t.ts order by q.ts desc limit 1
		) q on true`;
		const rows = await getPlanRows(db, sql);
		// Multi-asof predicates (q.ts <= t.ts and q.bid > t.ts) should bail.
		expect(findOp(rows, 'ASOFSCAN'), 'no asof scan with multi inequalities').to.equal(undefined);
	});

	it('AsofScan inherits left ordering as its monotonicOn', async () => {
		const sql = `select t.id, q.bid from (select * from trades order by ts) t
			left join lateral (
				select bid from quotes q where q.ts <= t.ts order by q.ts desc limit 1
			) q on true`;
		const rows = await getPlanRows(db, sql);
		const asof = findOp(rows, 'ASOFSCAN');
		expect(asof, 'asof scan present').to.not.equal(undefined);
		const physical = physicalOf(rows, 'ASOFSCAN');
		expect(physical, 'asof physical').to.not.equal(undefined);
		// Ordering should be inherited from the left subtree.
		expect(physical!.ordering, 'ordering inherited from left').to.be.an('array');
	});

	it('rule-disabled tuning falls back to the existing join path', async () => {
		const tuning = { ...DEFAULT_TUNING, disabledRules: new Set(['lateral-top1-asof']) };
		db.optimizer.updateTuning(tuning);
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts <= t.ts order by q.ts desc limit 1
		) q on true`;
		const rows = await getPlanRows(db, sql);
		expect(findOp(rows, 'ASOFSCAN'), 'no asof scan when disabled').to.equal(undefined);
	});

	// --- Strategy selection (hash → merge) -------------------------------------

	const UNPARTITIONED_DESC_SQL = `select t.id, q.bid from (select id, ts from trades order by ts) t left join lateral (
		select bid from quotes q where q.ts <= t.ts order by q.ts desc limit 1
	) q on true`;

	it('promotes to merge strategy when both inputs are co-ordered and the threshold is met', async () => {
		// Force the threshold to 0 so the small fixture's right-row estimate
		// crosses it.
		db.optimizer.updateTuning({
			...DEFAULT_TUNING,
			asof: { mergeRowThreshold: 0 },
		});
		const rows = await getPlanRows(db, UNPARTITIONED_DESC_SQL);
		const asof = asofPropsOf(rows);
		expect(asof, 'AsofScan node present').to.not.equal(undefined);
		expect(asof!.strategy).to.equal('merge');
	});

	it('keeps hash strategy when the merge threshold exceeds the right row estimate', async () => {
		// Set the threshold far above the small fixture's row count.
		db.optimizer.updateTuning({
			...DEFAULT_TUNING,
			asof: { mergeRowThreshold: 1_000_000 },
		});
		const rows = await getPlanRows(db, UNPARTITIONED_DESC_SQL);
		const asof = asofPropsOf(rows);
		expect(asof, 'AsofScan node present').to.not.equal(undefined);
		expect(asof!.strategy).to.equal('hash');
	});

	it('keeps hash strategy when asof-strategy-select is disabled', async () => {
		db.optimizer.updateTuning({
			...DEFAULT_TUNING,
			asof: { mergeRowThreshold: 0 },
			disabledRules: new Set(['asof-strategy-select']),
		});
		const rows = await getPlanRows(db, UNPARTITIONED_DESC_SQL);
		const asof = asofPropsOf(rows);
		expect(asof, 'AsofScan node present').to.not.equal(undefined);
		expect(asof!.strategy).to.equal('hash');
	});

	it('keeps hash strategy when partitioned (left lacks the partition-prefix ordering)', async () => {
		// Partitioned by symbol. With `ORDER BY ts` on the left, the left's
		// physical.ordering is just [(ts asc)] — no partition prefix — so the
		// merge rule bails even with the threshold set to 0.
		db.optimizer.updateTuning({
			...DEFAULT_TUNING,
			asof: { mergeRowThreshold: 0 },
		});
		const sql = `select t.id, q.bid from (select id, symbol, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.symbol = t.symbol and q.ts <= t.ts order by q.ts desc limit 1
		) q on true`;
		const rows = await getPlanRows(db, sql);
		const asof = asofPropsOf(rows);
		expect(asof, 'AsofScan node present').to.not.equal(undefined);
		expect(asof!.strategy).to.equal('hash');
	});

	it('merge strategy produces identical results to hash for the unpartitioned desc case', async () => {
		// Compare hash vs. merge end-to-end on a slightly richer fixture.
		await db.exec("INSERT INTO trades VALUES (4,'A',300),(5,'B',500),(6,'C',1000)");
		await db.exec("INSERT INTO quotes VALUES (300,'A',3.0,3.1),(450,'B',4.0,4.1),(800,'C',8.0,8.1)");

		const sql = `select t.id, q.bid from (select id, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.ts <= t.ts order by q.ts desc limit 1
		) q on true order by t.id`;

		const { hash, merge } = await rowsUnderBothStrategies(db, sql);
		expect(merge).to.deep.equal(hash);
	});

	it('merge strategy produces identical results to hash for the unpartitioned asc case', async () => {
		await db.exec("INSERT INTO trades VALUES (4,'A',300),(5,'B',500)");

		const sql = `select t.id, q.bid from (select id, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.ts >= t.ts order by q.ts asc limit 1
		) q on true order by t.id`;

		const { hash, merge } = await rowsUnderBothStrategies(db, sql);
		expect(merge).to.deep.equal(hash);
	});

	it('merge strategy handles strict desc and inner-join semantics identically to hash', async () => {
		// Strict desc + inner cross join lateral: left rows with no qualifier
		// must drop in both strategies.
		const sql = `select t.id, q.bid from (select id, ts from trades order by ts) t cross join lateral (
			select bid from quotes q where q.ts < t.ts order by q.ts desc limit 1
		) q order by t.id`;

		const { hash, merge } = await rowsUnderBothStrategies(db, sql);
		expect(merge).to.deep.equal(hash);
	});

	it('merge strategy preserves boundary-tie semantics (non-strict vs strict)', async () => {
		// Add an exact-match quote at one of the trade timestamps and verify
		// both non-strict (= matches) and strict (= excluded) cases produce
		// identical results under both strategies. Trade 2's ts is the tie, so
		// the two statements disagree on its bid and agree on every other row.
		//
		// Deliberately unfiltered: a `where t.id = 2` here plans the left side
		// through the `id` primary key, whose ordering is not the `ts` prefix the
		// merge rule requires, so the merge leg silently fell back to hash and the
		// comparison compared hash with hash. `rowsUnderBothStrategies` now fails
		// on that rather than passing vacuously.
		await db.exec("INSERT INTO quotes VALUES (200,'A',9.9,10.1)");

		const nonStrictSql = `select t.id, q.bid from (select id, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.ts <= t.ts order by q.ts desc limit 1
		) q on true order by t.id`;
		const strictSql = `select t.id, q.bid from (select id, ts from trades order by ts) t left join lateral (
			select bid from quotes q where q.ts < t.ts order by q.ts desc limit 1
		) q on true order by t.id`;

		const nonStrict = await rowsUnderBothStrategies(db, nonStrictSql);
		const strict = await rowsUnderBothStrategies(db, strictSql);

		expect(nonStrict.merge).to.deep.equal(nonStrict.hash);
		expect(strict.merge).to.deep.equal(strict.hash);
		// The tie is what this case is about: without this the two statements
		// could agree everywhere and the comparison above would prove nothing.
		expect(nonStrict.merge).to.not.deep.equal(strict.merge);
	});

	it('merge strategy produces identical results to hash when the right input carries a filter', async () => {
		// Regression: the merge asof scan's right slot must not shadow a Filter
		// inside its own right input while the right cursor peeks ahead
		// (bug-merge-join-right-slot-shadows-right-child-filter). The filter has
		// to live in a nested subquery — an extra predicate written directly in
		// the lateral body blocks the asof rewrite altogether. Deliberately no
		// outer `order by`: a Sort above the asof scan installs and drops its own
		// row context per row, which clears the stale claim and hides the bug.
		const sql = `select t.id, q.bid from (select id, ts from trades order by ts) t left join lateral (
			select bid from (select ts, bid from quotes where bid <> 2.0) q
			where q.ts >= t.ts order by q.ts asc limit 1
		) q on true`;

		const { hash, merge } = await rowsUnderBothStrategies(db, sql);
		expect(merge).to.deep.equal(hash);
	});

	// --- Input order -----------------------------------------------------------

	describe('input order', () => {
		/** Lateral over `body` with the left side sorted by `leftOrder`. */
		const lateral = (body: string, leftOrder = 'ts'): string =>
			`select t.id, q.bid from (select id, symbol, ts from trades order by ${leftOrder}) t left join lateral (${body}) q on true`;

		const LATEST = 'select bid from ticks q where q.ts <= t.ts order by q.ts desc limit 1';
		const EARLIEST = 'select bid from ticks q where q.ts >= t.ts order by q.ts limit 1';
		const LATEST_PER_SYMBOL = 'select bid from ticks q where q.symbol = t.symbol and q.ts <= t.ts order by q.ts desc limit 1';
		const LATEST_OF_LIMITED = `select bid from (select ts, bid from ticks order by bid desc limit 3) q
			where q.ts <= t.ts order by q.ts desc limit 1`;

		beforeEach(async () => {
			// Keyed by id, inserted out of time order: only the index is in time order.
			await db.exec('create table ticks (id integer primary key, symbol text, ts integer, bid real) using memory');
			await db.exec('create index ticks_ts on ticks (ts)');
			await db.exec("insert into ticks values (1,'A',190,1.9),(2,'B',50,0.5),(3,'A',250,2.5),(4,'A',90,0.9),(5,'B',140,1.4)");
		});

		async function rowsWithoutRule(sql: string): Promise<IdBid[]> {
			db.optimizer.updateTuning({ ...DEFAULT_TUNING, disabledRules: new Set(['lateral-top1-asof']) });
			const rows = await collectRows(db, sql);
			db.optimizer.updateTuning(DEFAULT_TUNING);
			return rows;
		}

		const countOp = (rows: PlanRow[], op: string): number => rows.filter(r => r.op === op).length;

		it('reads the right side through its time index, with no sort there', async () => {
			const rows = await getPlanRows(db, lateral(LATEST));
			expect(findOp(rows, 'ASOFSCAN'), 'asof scan present').to.not.equal(undefined);
			expect(rows.some(r => r.detail.includes('ticks_ts')), 'right side walks ticks_ts').to.equal(true);
			expect(countOp(rows, 'SORT'), 'only the left side sorts').to.equal(1);
		});

		it('keeps the sort over a right subquery with its own order by … limit', async () => {
			const rows = await getPlanRows(db, lateral(LATEST_OF_LIMITED));
			expect(findOp(rows, 'ASOFSCAN'), 'asof scan present').to.not.equal(undefined);
			expect(countOp(rows, 'SORT'), 'left sort, subquery sort, and the match-column sort').to.equal(3);
		});

		it('does not fire for a descending left side', async () => {
			const rows = await getPlanRows(db, lateral(LATEST, 'ts desc'));
			expect(findOp(rows, 'ASOFSCAN')).to.equal(undefined);
		});

		for (const [name, body] of Object.entries({ LATEST, EARLIEST, LATEST_PER_SYMBOL, LATEST_OF_LIMITED })) {
			it(`gives the rows of the plain lateral join: ${name}`, async () => {
				const sql = lateral(body);
				const plain = await rowsWithoutRule(sql);
				expect(asofPropsOf(await getPlanRows(db, sql)), 'asof scan present').to.not.equal(undefined);
				expect(await collectRows(db, sql), 'hash').to.deep.equal(plain);
				// A per-symbol lookup never merges: the left has no symbol prefix in its order.
				if (body !== LATEST_PER_SYMBOL) {
					expect((await rowsUnderBothStrategies(db, sql)).merge, 'merge').to.deep.equal(plain);
				}
			});
		}

		it('does not fire when the match columns have different collations', async () => {
			// The comparison is NOCASE and the right side sorts BINARY ('B' < 'C' < 'a' < 'd'),
			// so the last qualifying row for 'b' is 'a', not 'B'.
			await db.exec('create table words (id integer primary key, k text collate nocase) using memory');
			await db.exec('create table marks (k text primary key, bid real) using memory');
			await db.exec("insert into words values (1,'b'),(2,'c'),(3,'D')");
			await db.exec("insert into marks values ('a',1),('B',2),('C',3),('d',4)");
			const sql = `select w.id, q.bid from (select id, k from words order by k) w left join lateral (
				select bid from marks q where q.k <= w.k order by q.k desc limit 1
			) q on true`;
			expect(findOp(await getPlanRows(db, sql), 'ASOFSCAN')).to.equal(undefined);
			expect(await collectRows(db, sql)).to.deep.equal([{ id: 1, bid: 1 }, { id: 2, bid: 1 }, { id: 3, bid: 4 }]);
		});

		it('shows null for an unmatched row to an expression over the right column', async () => {
			// Trades 1 and 3 precede every tick. The expression reads the column by attribute,
			// while the merge's right scan already stands on the first tick.
			await db.exec('delete from ticks where ts < 190');
			const sql = lateral(LATEST).replace('q.bid from (', 'coalesce(q.bid, -1) as bid from (');
			const plain = await rowsWithoutRule(sql);
			expect(plain.some(r => r.bid === -1), 'some row is unmatched').to.equal(true);
			const { hash, merge } = await rowsUnderBothStrategies(db, sql);
			expect(hash, 'hash').to.deep.equal(plain);
			expect(merge, 'merge').to.deep.equal(plain);
		});

		it('does not fire when an equality compares with a column from outside the join', async () => {
			const sql = `select o.id, (select sum(q.bid) from (select id, ts from trades order by ts) t cross join lateral (
				select bid from ticks q where q.symbol = o.symbol and q.ts <= t.ts order by q.ts desc limit 1
			) q) as bid from trades o order by o.id`;
			expect(findOp(await getPlanRows(db, sql), 'ASOFSCAN')).to.equal(undefined);
			expect(await collectRows(db, sql)).to.deep.equal(await rowsWithoutRule(sql));
		});

		it('still fires when the right side reads a row from outside the join', async () => {
			const sql = `select o.id, (select sum(q.bid) from (select id, ts from trades order by ts) t cross join lateral (
				select bid from (select ts, bid from ticks where symbol = o.symbol) q where q.ts <= t.ts order by q.ts desc limit 1
			) q) as bid from trades o order by o.id`;
			const plain = await rowsWithoutRule(sql);
			expect(asofPropsOf(await getPlanRows(db, sql)), 'asof scan present').to.not.equal(undefined);
			expect(await collectRows(db, sql)).to.deep.equal(plain);
		});
	});
});
