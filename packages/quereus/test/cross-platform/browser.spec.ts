/**
 * Browser environment smoke test — verifies that core engine operations work
 * without Node.js-specific globals.
 *
 * Approach: temporarily remove Node.js globals (process, Buffer, __dirname, etc.)
 * from globalThis, run core CRUD operations, then restore them. This simulates
 * a browser environment and catches accidental Node.js API usage in the hot path.
 *
 * The globals must be back before Mocha regains control, so they are stubbed inside
 * the test body and never in hooks. Mocha reports a test before it runs `afterEach`,
 * and some reporters (`dot`) write through the global `process`: with it still missing
 * the reporter throws, the run stops there, and node exits 0 with no summary.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it } from 'mocha';
import { expect } from 'chai';
import { Database } from '../../src/index.js';

/** Node.js globals that do not exist in browser environments. */
const NODE_ONLY_GLOBALS = ['__dirname', '__filename'] as const;

/**
 * Stash and remove Node.js-specific globals so the engine runs in a
 * browser-like environment.  `process` is set to `undefined` so that
 * `typeof process` evaluates to `'undefined'`, matching browsers exactly.
 */
function stubNodeGlobals(): Map<string, unknown> {
	const saved = new Map<string, unknown>();

	for (const name of NODE_ONLY_GLOBALS) {
		if (name in globalThis) {
			saved.set(name, (globalThis as any)[name]);
			delete (globalThis as any)[name];
		}
	}

	// process → undefined (typeof process === 'undefined' in browsers)
	saved.set('process', globalThis.process);
	(globalThis as any).process = undefined;

	// Buffer → undefined (browsers use Uint8Array)
	if (typeof Buffer !== 'undefined') {
		saved.set('Buffer', (globalThis as any).Buffer);
		(globalThis as any).Buffer = undefined;
	}

	return saved;
}

function restoreNodeGlobals(saved: Map<string, unknown>): void {
	for (const [name, value] of saved) {
		(globalThis as any)[name] = value;
	}
}

async function collectRows(db: Database, sql: string): Promise<Record<string, unknown>[]> {
	const rows: Record<string, unknown>[] = [];
	for await (const row of db.eval(sql)) {
		rows.push(row);
	}
	return rows;
}

/** Rejects if `work` has not settled within `ms`; 0 means no limit, as in Mocha. */
async function withDeadline(work: Promise<void>, ms: number): Promise<void> {
	if (ms === 0) return work;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`Timeout of ${ms}ms exceeded`)), ms);
	});
	try {
		await Promise.race([work, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

async function runWithDatabase(body: (db: Database) => void | Promise<void>): Promise<void> {
	const db = new Database();
	try {
		await body(db);
	} finally {
		await db.close();
	}
}

/** Declares a test whose whole database lifetime runs without the Node.js globals. */
function itInBrowser(title: string, body: (db: Database) => void | Promise<void>): void {
	it(title, async function () {
		// Mocha's own timer would report the failure while the globals are still missing.
		const timeoutMs = this.timeout();
		this.timeout(0);

		const saved = stubNodeGlobals();
		try {
			await withDeadline(runWithDatabase(body), timeoutMs);
		} finally {
			restoreNodeGlobals(saved);
		}
	});
}

describe('Browser Environment Smoke Test', () => {
	itInBrowser('should create a database instance', db => {
		void expect(db).to.be.instanceOf(Database);
	});

	itInBrowser('should create a table and verify via schema()', async db => {
		await db.exec('create table t (id integer primary key, name text, value real)');

		const rows = await collectRows(db, "select name from schema() where type = 'table' and name = 't'");
		void expect(rows).to.have.length(1);
		void expect(rows[0].name).to.equal('t');
	});

	itInBrowser('should insert and select rows', async db => {
		await db.exec('create table items (id integer primary key, label text)');
		await db.exec("insert into items values (1, 'alpha'), (2, 'beta'), (3, 'gamma')");

		const rows = await collectRows(db, 'select * from items order by id');
		void expect(rows).to.have.length(3);
		void expect(rows[0]).to.deep.include({ id: 1, label: 'alpha' });
		void expect(rows[2]).to.deep.include({ id: 3, label: 'gamma' });
	});

	itInBrowser('should update rows', async db => {
		await db.exec('create table data (k text primary key, v integer)');
		await db.exec("insert into data values ('x', 10), ('y', 20)");
		await db.exec("update data set v = 99 where k = 'x'");

		const rows = await collectRows(db, "select v from data where k = 'x'");
		void expect(rows).to.have.length(1);
		void expect(rows[0].v).to.equal(99);
	});

	itInBrowser('should delete rows', async db => {
		await db.exec('create table tmp (id integer primary key)');
		await db.exec('insert into tmp values (1), (2), (3)');
		await db.exec('delete from tmp where id = 2');

		const rows = await collectRows(db, 'select id from tmp order by id');
		void expect(rows).to.have.length(2);
		void expect(rows.map(r => r.id)).to.deep.equal([1, 3]);
	});

	itInBrowser('should handle aggregation queries', async db => {
		await db.exec('create table nums (val integer)');
		await db.exec('insert into nums values (10), (20), (30)');

		const rows = await collectRows(db, 'select sum(val) as total, count(*) as cnt from nums');
		void expect(rows).to.have.length(1);
		void expect(rows[0].total).to.equal(60);
		void expect(rows[0].cnt).to.equal(3);
	});

	itInBrowser('should handle joins', async db => {
		await db.exec('create table users (id integer primary key, name text)');
		await db.exec('create table orders (id integer primary key, user_id integer, item text)');
		await db.exec("insert into users values (1, 'Alice'), (2, 'Bob')");
		await db.exec(
			"insert into orders values (1, 1, 'Widget'), (2, 1, 'Gadget'), (3, 2, 'Gizmo')",
		);

		const rows = await collectRows(db,
			'select u.name, o.item from users u join orders o on u.id = o.user_id order by o.id',
		);
		void expect(rows).to.have.length(3);
		void expect(rows[0]).to.deep.include({ name: 'Alice', item: 'Widget' });
		void expect(rows[2]).to.deep.include({ name: 'Bob', item: 'Gizmo' });
	});

	itInBrowser('should handle subqueries', async db => {
		await db.exec('create table scores (player text, points integer)');
		await db.exec(
			"insert into scores values ('a', 100), ('b', 200), ('a', 150), ('b', 300)",
		);

		const rows = await collectRows(db,
			'select player, total from (select player, sum(points) as total from scores group by player) sub order by total desc',
		);
		void expect(rows).to.have.length(2);
		void expect(rows[0]).to.deep.include({ player: 'b', total: 500 });
		void expect(rows[1]).to.deep.include({ player: 'a', total: 250 });
	});
});
