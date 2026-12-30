import { expect } from 'chai';
import { Database, type SqlValue } from '../../src/index.js';
import { encodeKeyTuple } from '../../src/util/key-tuple-codec.js';

/**
 * Regression test for the savepoint-merge state machine in
 * `TransactionManager`. The change-capture path is exercised end-to-end via
 * `registerCaptureSpec` + `getChangedTuples` so that any divergence between
 * `mergeRecord` (record-time merge) and `releaseSavepointLayer` (savepoint
 * RELEASE merge) shows up here.
 *
 * Specifically targets the case where an UPDATE in a parent layer is
 * followed by another UPDATE in a savepoint that is then RELEASEd: the
 * merged record must keep the parent layer's `oldProjection` so per-group
 * dispatch can still see the row's pre-savepoint state.
 */
describe('TransactionManager: savepoint merge preserves earliest oldProjection', () => {
	let db: Database;
	beforeEach(() => { db = new Database(); });
	afterEach(async () => { await db.close(); });

	it('UPDATE-then-savepoint-UPDATE-then-RELEASE keeps the original OLD projection', async () => {
		await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, grp INTEGER) USING memory');
		await db.exec('INSERT INTO t VALUES (1, 100)');

		// Register capture demand for the `grp` column (index 1) so OLD/NEW
		// projections retain it across record paths and savepoint merges.
		const dispose = db.registerCaptureSpec('main.t', { extraColumns: new Set([1]) });
		try {
			await db.exec('BEGIN');
			// Outer UPDATE: 100 → 200 (oldProjection.grp = 100)
			await db.exec('UPDATE t SET grp = 200 WHERE id = 1');
			await db.exec('SAVEPOINT sp1');
			// Inner UPDATE: 200 → 300. After RELEASE, the merged record must
			// carry oldProjection.grp = 100 (from the parent layer) and
			// newProjection.grp = 300 (from the inner layer).
			await db.exec('UPDATE t SET grp = 300 WHERE id = 1');
			await db.exec('RELEASE SAVEPOINT sp1');

			const tuples = db.getChangedTuples('main.t', [1], [0]);
			// For an UPDATE, getChangedTuples emits BOTH OLD and NEW projections.
			// We expect to see the original OLD value (100) AND the latest NEW
			// value (300). The intermediate value (200) may or may not appear
			// depending on the merge path, but 100 must appear or per-group
			// dispatch will silently miss the original group.
			const flat = tuples.map(t => t[0]);
			expect(flat).to.include(100, 'original OLD projection lost on RELEASE');
			expect(flat).to.include(300, 'latest NEW projection missing after RELEASE');

			await db.exec('ROLLBACK');
		} finally {
			dispose();
		}
	});

	it('mergeRecord and savepoint RELEASE produce equivalent results for INSERT-then-UPDATE', async () => {
		await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, grp INTEGER) USING memory');
		const dispose = db.registerCaptureSpec('main.t', { extraColumns: new Set([1]) });
		try {
			await db.exec('BEGIN');
			await db.exec('INSERT INTO t VALUES (1, 100)');
			await db.exec('SAVEPOINT sp1');
			await db.exec('UPDATE t SET grp = 200 WHERE id = 1');
			await db.exec('RELEASE SAVEPOINT sp1');

			// INSERT-then-UPDATE merges to INSERT with refreshed newProjection;
			// no oldProjection should be emitted.
			const tuples = db.getChangedTuples('main.t', [1], [0]);
			const flat = tuples.map(t => t[0]);
			expect(flat).to.deep.equal([200]);
			await db.exec('ROLLBACK');
		} finally {
			dispose();
		}
	});

	it('savepoint INSERT-then-DELETE collapses to no record on RELEASE, and the table still counts as written', async () => {
		await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, grp INTEGER) USING memory');
		const dispose = db.registerCaptureSpec('main.t', { extraColumns: new Set([1]) });
		try {
			await db.exec('BEGIN');
			await db.exec('SAVEPOINT sp1');
			await db.exec('INSERT INTO t VALUES (1, 100)');
			await db.exec('DELETE FROM t WHERE id = 1');
			await db.exec('RELEASE SAVEPOINT sp1');

			expect(db.getChangedTuples('main.t', [1], [0])).to.deep.equal([]);
			expect(db._transactionWroteTable('main', 't')).to.equal(true);
			await db.exec('ROLLBACK');
		} finally {
			dispose();
		}
	});
});

/**
 * V8 limits the entries of one Map, so merging a released layer into its parent can throw
 * once a transaction has written millions of rows. The failed release must cost the
 * enclosing savepoint nothing. Records are only added one by one to a parent layer that
 * already has the table, so every layer released into here has written `child`.
 */
describe('TransactionManager: a savepoint release that throws', () => {
	let db: Database;
	beforeEach(async () => {
		db = new Database();
		await db.exec(`
			create table parent (id integer primary key);
			insert into parent values (1);
			create table child (id integer primary key, pid integer not null, foreign key (pid) references parent(id));
		`);
	});
	afterEach(async () => { await db.close(); });

	/** Runs `sql` with every savepoint release failing to add `fullAtKey` to a Map that lacks it. */
	async function execWithFullMap(sql: string, fullAtKey: SqlValue[], failFrom = 1): Promise<unknown> {
		const key = encodeKeyTuple(fullAtKey);
		const manager = (db as unknown as { transactionManager: { releaseSavepoint(name: string): number } }).transactionManager;
		const release = manager.releaseSavepoint;
		const set = Map.prototype.set;
		let attempts = 0;
		manager.releaseSavepoint = function (name) {
			Map.prototype.set = function (k, v) {
				if (k === key && !this.has(k) && ++attempts >= failFrom) throw new RangeError('Map maximum size exceeded');
				return set.call(this, k, v);
			};
			try {
				return release.call(this, name);
			} finally {
				Map.prototype.set = set;
			}
		};
		try {
			await db.exec(sql);
			return undefined;
		} catch (e) {
			return e;
		} finally {
			manager.releaseSavepoint = release;
		}
	}

	async function childIds(): Promise<SqlValue[]> {
		const ids: SqlValue[] = [];
		for await (const row of db.eval('select id from child order by id')) ids.push(row.id);
		return ids;
	}

	// The failed statement moves the bad row's key, so its layer holds a delete of the bad
	// row beside the insert that cannot be added. Row 5 is valid.
	for (const [where, setup] of [
		['in the enclosing savepoint', 'begin; savepoint s1; insert into child values (-1, 999), (5, 1)'],
		['before the enclosing savepoint', 'begin; insert into child values (-1, 999); savepoint s1; insert into child values (5, 1)'],
	]) {
		it(`keeps the check of a row written ${where}`, async () => {
			await db.exec(setup);
			const failure = await execWithFullMap('update child set id = 2 where id = -1', [2]);
			expect(String(failure)).to.contain('Map maximum size exceeded');
			expect(await childIds()).to.deep.equal([-1, 5]);

			await db.exec('release s1');
			let refusal: unknown;
			try {
				await db.exec('commit');
			} catch (e) {
				refusal = e;
			}
			expect(String(refusal)).to.match(/constraint failed/i);
			expect(await childIds()).to.deep.equal([]);
		});
	}

	it('leaves connections and engine at the same depth when only the upper savepoints were released', async () => {
		await db.exec(`
			begin; insert into child values (8, 1);
			savepoint a; insert into child values (9, 1);
			savepoint b; insert into child values (1, 1);
		`);
		// The first merge, of b into a, succeeds; the second, of a into the base, does not.
		const failure = await execWithFullMap('release a', [1], 2);
		expect(String(failure)).to.contain('Map maximum size exceeded');

		await db.exec('savepoint c; insert into child values (2, 1); rollback to c');
		expect(await childIds()).to.deep.equal([1, 8, 9]);
		await db.exec('release a; commit');
		expect(await childIds()).to.deep.equal([1, 8, 9]);
	});
});
