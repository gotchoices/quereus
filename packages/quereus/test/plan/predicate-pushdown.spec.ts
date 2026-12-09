import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import { planRows, planOps, allRows, isDescendantOf } from './_helpers.js';

describe('Plan shape: predicate pushdown', () => {
	let db: Database;

	beforeEach(() => {
		db = new Database();
	});

	afterEach(async () => {
		await db.close();
	});

	describe('predicate pushed below join', () => {
		beforeEach(async () => {
			await db.exec("CREATE TABLE a (id INTEGER PRIMARY KEY, x INTEGER, name TEXT) USING memory");
			await db.exec("CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER, label TEXT) USING memory");
			await db.exec("INSERT INTO a VALUES (1, 5, 'lo'), (2, 15, 'mid'), (3, 25, 'hi')");
			await db.exec("INSERT INTO b VALUES (10, 1, 'alpha'), (20, 2, 'beta'), (30, 3, 'gamma')");
		});

		it('join with single-table predicate contains both FILTER and JOIN nodes', async () => {
			const q = "SELECT * FROM a JOIN b ON a.id = b.a_id WHERE a.x > 10";
			const rows = await planRows(db, q);

			const joinRow = rows.find(r => r.op.includes('JOIN'));
			const filterRow = rows.find(r => r.op === 'FILTER');
			expect(joinRow, 'Plan should contain a JOIN node').to.exist;
			expect(filterRow, 'Plan should contain a FILTER node for a.x > 10').to.exist;
		});

		it('returns correct results after pushdown', async () => {
			const q = "SELECT a.name, b.label FROM a JOIN b ON a.id = b.a_id WHERE a.x > 10";
			const results = await allRows<{ name: string; label: string }>(db, q);
			expect(results).to.have.lengthOf(2);
			for (const row of results) {
				expect(['mid', 'hi']).to.include(row.name);
			}
		});
	});

	describe('predicate pushed through projection / alias', () => {
		beforeEach(async () => {
			await db.exec("CREATE TABLE a (id INTEGER PRIMARY KEY, x INTEGER, name TEXT) USING memory");
			await db.exec("INSERT INTO a VALUES (1, 5, 'lo'), (2, 15, 'mid'), (3, 25, 'hi')");
		});

		it('pushes predicate on original column through subquery projection', async () => {
			const q = "SELECT * FROM (SELECT a.*, a.x + 1 AS y FROM a) v WHERE v.x > 10";
			const ops = await planOps(db, q);

			const hasFilter = ops.includes('FILTER');
			const hasAccess = ops.some(op =>
				op === 'SEQSCAN' || op === 'INDEXSCAN' || op === 'INDEXSEEK'
			);
			expect(hasAccess, 'Plan should contain an access node for the base table').to.equal(true);

			if (hasFilter) {
				const rows = await planRows(db, q);
				const accessRow = rows.find(r =>
					r.op === 'SEQSCAN' || r.op === 'INDEXSCAN' || r.op === 'INDEXSEEK'
				);
				const filterRow = rows.find(r => r.op === 'FILTER');

				if (accessRow && filterRow) {
					const filterIsAboveAccess = isDescendantOf(rows, accessRow.id, filterRow.id);
					expect(
						filterIsAboveAccess,
						'FILTER should be close to the base scan (pushed through projection)'
					).to.equal(true);
				}
			}
		});

		it('pushes PK predicate through view into INDEXSEEK', async () => {
			await db.exec("CREATE VIEW va AS SELECT id, x, name FROM a");
			const q = "SELECT * FROM va WHERE id = 2";

			const ops = await planOps(db, q);
			expect(ops).to.include('INDEXSEEK', 'PK predicate through view should become INDEXSEEK');
			expect(ops).to.not.include('FILTER', 'No residual FILTER after PK pushdown');
		});

		/**
		 * Regression guard for `bug-correlated-filter-not-pushed-into-view-with-computed-column`.
		 *
		 * `twice` keeps the view's Project in the plan (an identity projection is elided), and
		 * the lookup key is a column of the ENCLOSING query's row. That id is neither in the
		 * Project's input nor defined anywhere in its subtree, so the conjunct must still move
		 * below the Project and reach the base table as a seek — before the fix the whole view
		 * was scanned once per outer row.
		 */
		it('pushes a correlated predicate through a view that also computes a column', async () => {
			await db.exec("CREATE TABLE o (oid INTEGER PRIMARY KEY) USING memory");
			await db.exec("INSERT INTO o VALUES (2), (3), (9)");
			await db.exec("CREATE VIEW vb AS SELECT id, x, name, x * 2 AS twice FROM a");
			const q = "SELECT o.oid, (SELECT v.name FROM vb v WHERE v.id = o.oid) AS n FROM o";

			const rows = await planRows(db, q);
			const detail = JSON.stringify(rows.map(r => `${r.op} ${r.object_name ?? ''}`));
			const accessOfA = rows.filter(r => (r.object_name ?? '').toLowerCase().endsWith('.a'));
			expect(accessOfA.map(r => r.op), detail).to.include('INDEXSEEK');
			expect(accessOfA.map(r => r.op), detail).to.not.include('INDEXSCAN');
			expect(rows.map(r => r.op), detail).to.not.include('FILTER');

			expect(await allRows<{ oid: number; n: string | null }>(db, q)).to.deep.equal([
				{ oid: 2, n: 'mid' }, { oid: 3, n: 'hi' }, { oid: 9, n: null },
			]);
		});

		it('returns correct results when predicate is pushed through projection', async () => {
			const q = "SELECT * FROM (SELECT a.*, a.x + 1 AS y FROM a) v WHERE v.x > 10";
			const results = await allRows<{ id: number; x: number; name: string; y: number }>(db, q);
			expect(results).to.have.lengthOf(2);
			for (const row of results) {
				expect(row.x).to.be.greaterThan(10);
			}
		});
	});

	describe('predicate pushed through a union all view with a computed column', () => {
		beforeEach(async () => {
			await db.exec("create table Solid (entity_id integer primary key, parameters text) using memory");
			await db.exec("create table Instance (entity_id integer primary key, prototype_id integer) using memory");
			await db.exec("create table Component (entity_id integer primary key, parameters text) using memory");
			await db.exec(`create view EP as
				select d.entity_id as entity_id, json_extract(decl.value, '$.name') as name, decl.value as value
				from (select s.entity_id as entity_id, s.parameters as parameters from Solid s
					union all select i.entity_id, s.parameters from Instance i join Solid s on s.entity_id = i.prototype_id
					union all select i.entity_id, c.parameters from Instance i join Component c on c.entity_id = i.prototype_id) d
				cross join lateral json_each(d.parameters) decl`);
			await db.exec(`insert into Solid values (1, '[{"name":"flow","v":1},{"name":"size","v":2}]'), (2, '[{"name":"flow","v":3}]')`);
			await db.exec(`insert into Component values (5, '[{"name":"flow","v":5}]')`);
			await db.exec("insert into Instance values (10, 1), (11, 2), (12, 5)");
		});

		const q = "select value from EP where entity_id = :id and name = 'flow'";

		it('seeks every table instead of scanning each arm', async () => {
			const rows = await planRows(db, q);
			const access = rows.filter(r => r.op === 'SEQSCAN' || r.op === 'INDEXSCAN' || r.op === 'INDEXSEEK');
			expect(access.map(r => r.op), JSON.stringify(rows.map(r => `${r.op} ${r.object_name ?? ''}`)))
				.to.satisfy((ops: string[]) => ops.every(op => op === 'INDEXSEEK'));
			const sought = new Set(access.map(r => (r.object_name ?? '').toLowerCase().replace(/^main\./, '')));
			expect([...sought].sort()).to.deep.equal(['component', 'instance', 'solid']);
		});

		it('returns the filtered rows', async () => {
			const results: unknown[] = [];
			for await (const r of db.eval(q, { id: 10 })) results.push(JSON.parse(String(r.value)));
			expect(results).to.deep.equal([{ name: 'flow', v: 1 }]);
		});
	});
});
