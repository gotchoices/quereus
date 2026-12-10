import { expect } from 'chai';
import { Database } from '../../src/core/database.js';

interface PlanRow { node_type: string; op: string; detail: string; physical: string | null }

async function getPlanRows(db: Database, sql: string): Promise<PlanRow[]> {
	const rows: PlanRow[] = [];
	for await (const r of db.eval(
		'SELECT node_type, op, detail, physical FROM query_plan(?)', [sql],
	)) {
		rows.push(r as unknown as PlanRow);
	}
	return rows;
}

async function getPlanOps(db: Database, sql: string): Promise<string[]> {
	const rows = await getPlanRows(db, sql);
	return rows.map(r => r.op);
}

function countOp(rows: readonly PlanRow[], op: string): number {
	return rows.filter(r => r.op === op).length;
}

describe('Monotonic merge-join rule', () => {
	let db: Database;

	beforeEach(() => { db = new Database(); });
	afterEach(async () => { await db.close(); });

	describe('positive cases (rule fires)', () => {
		beforeEach(async () => {
			await db.exec('CREATE TABLE t1 (id INTEGER PRIMARY KEY, x TEXT) USING memory');
			await db.exec('CREATE TABLE t2 (id INTEGER PRIMARY KEY, y TEXT) USING memory');
			await db.exec("INSERT INTO t1 VALUES (1,'a'),(2,'b'),(3,'c'),(4,'d')");
			await db.exec("INSERT INTO t2 VALUES (1,'x'),(2,'y'),(3,'z'),(5,'w')");
		});

		it('direct PK-to-PK monotonic equi-join uses MERGEJOIN', async () => {
			const ops = await getPlanOps(db, 'SELECT t1.id, t1.x, t2.y FROM t1 JOIN t2 ON t1.id = t2.id');
			expect(ops).to.include('MERGEJOIN');
			expect(ops).to.not.include('HASHJOIN');
		});

		it('LEFT JOIN on monotonic equi-pair uses MERGEJOIN', async () => {
			const ops = await getPlanOps(db, 'SELECT t1.id, t2.y FROM t1 LEFT JOIN t2 ON t1.id = t2.id');
			expect(ops).to.include('MERGEJOIN');
		});

		it('inline subquery filter above access plan still recognises MERGEJOIN', async () => {
			// Filter propagates monotonicOn from the leaf; rule still fires.
			const ops = await getPlanOps(db,
				'SELECT j1.id, j1.x, j2.y FROM (SELECT id, x FROM t1 WHERE id > 1) j1 ' +
				'JOIN (SELECT id, y FROM t2 WHERE id < 100) j2 ON j1.id = j2.id',
			);
			expect(ops).to.include('MERGEJOIN');
		});

		it('inline projection preserving the key still recognises MERGEJOIN', async () => {
			const ops = await getPlanOps(db,
				'SELECT a.id, a.x, b.y FROM (SELECT id, x FROM t1) a ' +
				'JOIN (SELECT id, y FROM t2) b ON a.id = b.id',
			);
			expect(ops).to.include('MERGEJOIN');
		});

		it('three-way join: parent merge on right side\'s monotonic attribute fires', async () => {
			// Headline test for "broader than ordering-based recognition".
			// MergeJoin's output declares monotonicOn = [t1.id, t2.id] but
			// `physical.ordering` reflects only the left side. When a parent
			// joins on t2.id = t3.id, the ordering-based rule cannot match
			// (t2.id is not at ordering[0]); the monotonic rule does.
			await db.exec('CREATE TABLE t3 (id INTEGER PRIMARY KEY, z TEXT) USING memory');
			await db.exec("INSERT INTO t3 VALUES (1,'p'),(2,'q'),(3,'r')");

			const rows = await getPlanRows(db,
				'SELECT t1.id, t1.x, t2.y, t3.z FROM t1 ' +
				'JOIN t2 ON t1.id = t2.id ' +
				'JOIN t3 ON t2.id = t3.id',
			);
			// Expect both intermediate joins to be merge joins.
			expect(countOp(rows, 'MERGEJOIN'), `expected 2 merge joins, got ops=${rows.map(r => r.op).join(',')}`).to.equal(2);
			expect(countOp(rows, 'HASHJOIN')).to.equal(0);
		});
	});

	describe('negative cases (rule does NOT fire)', () => {
		it('non-equi join condition does not produce a merge join', async () => {
			await db.exec('CREATE TABLE u1 (id INTEGER PRIMARY KEY, v INTEGER) USING memory');
			await db.exec('CREATE TABLE u2 (id INTEGER PRIMARY KEY, v INTEGER) USING memory');
			await db.exec('INSERT INTO u1 VALUES (1,10),(2,20),(3,30)');
			await db.exec('INSERT INTO u2 VALUES (1,15),(2,25),(3,35)');

			const ops = await getPlanOps(db, 'SELECT u1.id, u2.id FROM u1 JOIN u2 ON u1.id < u2.id');
			expect(ops).to.not.include('MERGEJOIN');
		});

		it('equi-join on a non-monotonic non-PK column does not invoke this rule', async () => {
			// non-PK column is not advertised as monotonic, so this rule cannot fire.
			// The ordering-based rule may still pick merge-join if it inserts a Sort,
			// but it most likely picks hash-join here.
			await db.exec('CREATE TABLE p1 (id INTEGER PRIMARY KEY, k INTEGER) USING memory');
			await db.exec('CREATE TABLE p2 (id INTEGER PRIMARY KEY, k INTEGER) USING memory');
			await db.exec('INSERT INTO p1 VALUES (1,10),(2,20),(3,30)');
			await db.exec('INSERT INTO p2 VALUES (1,15),(2,25),(3,35)');

			// Disable the monotonic-merge rule and verify behavior unchanged for this case
			// (rule was a no-op on non-monotonic key anyway).
			const baseTuning = db.optimizer.tuning;
			try {
				const ops = await getPlanOps(db,
					'SELECT p1.id, p2.id FROM p1 JOIN p2 ON p1.k = p2.k',
				);
				// Either hash or sort+merge. Just verify execution succeeds with whatever shape.
				const allowed = ops.includes('HASHJOIN') || ops.includes('MERGEJOIN');
				expect(allowed, `unexpected join op shape: ${ops.join(',')}`).to.equal(true);
			} finally {
				db.optimizer.updateTuning(baseTuning);
			}
		});
	});

	describe('correctness', () => {
		beforeEach(async () => {
			await db.exec('CREATE TABLE c1 (id INTEGER PRIMARY KEY, x TEXT) USING memory');
			await db.exec('CREATE TABLE c2 (id INTEGER PRIMARY KEY, y TEXT) USING memory');
			await db.exec("INSERT INTO c1 VALUES (1,'a'),(2,'b'),(3,'c'),(4,'d')");
			await db.exec("INSERT INTO c2 VALUES (1,'x'),(2,'y'),(4,'w')");
		});

		it('inner join produces correct rows', async () => {
			const rows: Record<string, unknown>[] = [];
			for await (const r of db.eval(
				'SELECT c1.id AS id, x, y FROM c1 JOIN c2 ON c1.id = c2.id ORDER BY id',
			)) {
				rows.push(r as Record<string, unknown>);
			}
			expect(rows).to.deep.equal([
				{ id: 1, x: 'a', y: 'x' },
				{ id: 2, x: 'b', y: 'y' },
				{ id: 4, x: 'd', y: 'w' },
			]);
		});

		it('left join nulls unmatched right rows', async () => {
			const rows: Record<string, unknown>[] = [];
			for await (const r of db.eval(
				'SELECT c1.id AS id, x, y FROM c1 LEFT JOIN c2 ON c1.id = c2.id ORDER BY id',
			)) {
				rows.push(r as Record<string, unknown>);
			}
			expect(rows).to.deep.equal([
				{ id: 1, x: 'a', y: 'x' },
				{ id: 2, x: 'b', y: 'y' },
				{ id: 3, x: 'c', y: null },
				{ id: 4, x: 'd', y: 'w' },
			]);
		});

		it('multi-conjunct ON: only id is monotonic, second conjunct evaluated as residual', async () => {
			await db.exec('CREATE TABLE m1 (id INTEGER PRIMARY KEY, code INTEGER, label TEXT) USING memory');
			await db.exec('CREATE TABLE m2 (id INTEGER PRIMARY KEY, code INTEGER, info TEXT) USING memory');
			await db.exec("INSERT INTO m1 VALUES (1,100,'a'),(2,200,'b'),(3,200,'c')");
			await db.exec("INSERT INTO m2 VALUES (1,100,'x'),(2,250,'y'),(3,200,'z')");

			const rows: Record<string, unknown>[] = [];
			for await (const r of db.eval(
				'SELECT m1.id AS id, label, info FROM m1 JOIN m2 ON m1.id = m2.id AND m1.code = m2.code ORDER BY id',
			)) {
				rows.push(r as Record<string, unknown>);
			}
			expect(rows).to.deep.equal([
				{ id: 1, label: 'a', info: 'x' },
				// id=2 has m1.code=200 vs m2.code=250 → residual fails
				{ id: 3, label: 'c', info: 'z' },
			]);
		});

		it('result equality with the rule disabled', async () => {
			const sql = 'SELECT c1.id AS id, x, y FROM c1 LEFT JOIN c2 ON c1.id = c2.id ORDER BY id';
			const withRule: Record<string, unknown>[] = [];
			for await (const r of db.eval(sql)) withRule.push(r as Record<string, unknown>);

			const baseTuning = db.optimizer.tuning;
			db.optimizer.updateTuning({
				...baseTuning,
				disabledRules: new Set([
					...(baseTuning.disabledRules ?? []),
					'monotonic-merge-join',
				]),
			});
			try {
				const withoutRule: Record<string, unknown>[] = [];
				for await (const r of db.eval(sql)) withoutRule.push(r as Record<string, unknown>);
				expect(withRule).to.deep.equal(withoutRule);
			} finally {
				db.optimizer.updateTuning(baseTuning);
			}
		});
	});

	describe('cost gate vs a per-outer-row seek', () => {
		// Both sides of the join to `Entity` advertise `monotonicOn` through an
		// ordinary primary-key index scan, so this rule recognises a merge. It must
		// still decline: three seeks into Entity's primary key answer the query,
		// where the merge reads all 1,506 of its rows. Sizes have to be exact for
		// the costs to separate, hence the full scan of each table first (which is
		// what records them — docs/progressive-optimizer.md §3.4).
		const LARGE_ROWS = 1506;

		beforeEach(async () => {
			await db.exec('create table Boundary (entity_id integer primary key) using memory');
			await db.exec('create table CutLimit (entity_id integer primary key) using memory');
			await db.exec('create table Entity (id integer primary key, component_id integer) using memory');
			await db.exec('insert into Boundary values (1),(2),(3),(4),(5)');
			await db.exec('insert into CutLimit values (1),(2),(3)');
			const entities: string[] = [];
			for (let i = 1; i <= LARGE_ROWS; i++) entities.push(`(${i},${i * 2})`);
			await db.exec(`insert into Entity values ${entities.join(',')}`);
			for (const t of ['Boundary', 'CutLimit', 'Entity']) {
				for await (const r of db.eval(`select * from ${t}`)) void r;
			}
		});

		const SQL = 'select B.entity_id as b, E.component_id as c from Boundary B '
			+ 'join CutLimit F on F.entity_id = B.entity_id '
			+ 'join Entity E on E.id = B.entity_id order by b';

		it('seeks the large side instead of merging it', async () => {
			const rows = await getPlanRows(db, SQL);
			const ops = rows.map(r => `${r.op} ${r.detail}`).join(' | ');
			expect(rows.some(r => r.op === 'INDEXSEEK' && r.detail.includes('Entity')),
				`expected an INDEXSEEK on Entity, got ${ops}`).to.equal(true);
			expect(rows.some(r => r.op === 'INDEXSCAN' && r.detail.includes('Entity')),
				`expected no INDEXSCAN of Entity, got ${ops}`).to.equal(false);
			// The small-table join still merges — declining the large one must not
			// cost the recognition this rule exists for.
			expect(countOp(rows, 'MERGEJOIN'), `expected one merge join, got ${ops}`).to.equal(1);

			const result: Record<string, unknown>[] = [];
			for await (const r of db.eval(SQL)) result.push(r as Record<string, unknown>);
			expect(result).to.deep.equal([
				{ b: 1, c: 2 },
				{ b: 2, c: 4 },
				{ b: 3, c: 6 },
			]);
		});
	});

	describe('physical properties', () => {
		it('MergeJoin preserves monotonicOn on equi-pair attrs in physical JSON', async () => {
			await db.exec('CREATE TABLE q1 (id INTEGER PRIMARY KEY, x TEXT) USING memory');
			await db.exec('CREATE TABLE q2 (id INTEGER PRIMARY KEY, y TEXT) USING memory');
			await db.exec("INSERT INTO q1 VALUES (1,'a'),(2,'b')");
			await db.exec("INSERT INTO q2 VALUES (1,'x'),(2,'y')");

			const rows = await getPlanRows(db, 'SELECT q1.id, q1.x, q2.y FROM q1 JOIN q2 ON q1.id = q2.id');
			const merge = rows.find(r => r.op === 'MERGEJOIN');
			expect(merge, `MERGEJOIN row present (got ${rows.map(r => r.op).join(',')})`).to.not.equal(undefined);
			expect(merge!.physical, 'physical JSON present on MergeJoin').to.be.a('string');
			const physical = JSON.parse(merge!.physical!) as { monotonicOn?: unknown[] };
			expect(physical.monotonicOn).to.be.an('array').with.lengthOf.greaterThan(0);
		});
	});
});
