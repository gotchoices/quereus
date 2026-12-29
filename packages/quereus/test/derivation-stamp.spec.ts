import { expect } from 'chai';
import { Database } from '../src/index.js';
import { BUILTIN_SEMANTICS_EDITION, computeDerivationStamp } from '../src/schema/derivation-stamp.js';
import { deriveBackingShape } from '../src/runtime/emit/materialized-view-helpers.js';
import { astToString } from '../src/emit/ast-stringify.js';
import type { SqlValue } from '../src/common/types.js';
import { StampDisk, StampKeepingMemoryModule } from './util/stamp-keeping-module.js';

/**
 * The derivation stamp (docs/mv-backing-host.md § Derivation stamp): what a maintained table's
 * stored rows were computed from, staged on the backing connection by every full re-derivation
 * so a storage module can reuse the rows on a later open — which `create table … maintained as`
 * does when the stored stamp matches (§ Adopt on create).
 */

/** The stamp of maintained table `name`, computed the way the attach path computes it. */
function stampOf(db: Database, name: string): string | undefined {
	const record = db.schemaManager.getMaintainedTable('main', name)!;
	const shape = deriveBackingShape(db, 'main', astToString(record.derivation.selectAst), record.derivation.columns,
		{ moduleName: record.vtabModuleName, moduleArgs: record.vtabArgs, against: record });
	return computeDerivationStamp(db, record, shape);
}

async function withSource(setup: (db: Database) => void = () => {}): Promise<Database> {
	const db = new Database();
	setup(db);
	await db.exec(`
		create table t (id integer primary key, v integer);
		insert into t values (1, 10), (2, 20);
	`);
	return db;
}

describe('Derivation stamp', () => {
	describe('computeDerivationStamp', () => {
		const dbs: Database[] = [];
		afterEach(async () => { await Promise.all(dbs.splice(0).map(db => db.close())); });
		async function open(setup?: (db: Database) => void): Promise<Database> {
			const db = await withSource(setup);
			dbs.push(db);
			return db;
		}

		it('renders the same declaration the same way in two databases', async () => {
			const versioned = (db: Database) => db.createScalarFunction('f', { numArgs: 1, deterministic: true, version: '1' }, x => Number(x) + 1);
			const [a, b] = [await open(versioned), await open(versioned)];
			for (const db of [a, b]) await db.exec('create materialized view m as select id, f(v) as w from t');
			const stamp = stampOf(a, 'm');
			expect(stamp).to.be.a('string');
			expect(stampOf(b, 'm')).to.equal(stamp);
		});

		it('is absent when the body calls a function with neither version nor replicable', async () => {
			const db = await open(d => d.createScalarFunction('f', { numArgs: 1, deterministic: true }, x => Number(x) + 1));
			await db.exec('create materialized view m as select id, f(v) as w from t');
			expect(stampOf(db, 'm')).to.equal(undefined);
		});

		it('is present for a replicable function and changes when a function version changes', async () => {
			const db = await open(d => {
				d.createScalarFunction('r', { numArgs: 1, deterministic: true, replicable: true }, x => Number(x) * 2);
				d.createScalarFunction('f', { numArgs: 1, deterministic: true, version: '1' }, x => Number(x) + 1);
			});
			await db.exec('create materialized view m as select id, r(f(v)) as w from t');
			const before = stampOf(db, 'm');
			expect(before).to.be.a('string');
			db.createScalarFunction('f', { numArgs: 1, deterministic: true, version: '2' }, x => Number(x) + 2);
			const after = stampOf(db, 'm');
			expect(after).to.be.a('string');
			expect(after).to.not.equal(before);
		});

		it('changes when the declaration of a source the body only filters on changes', async () => {
			// The output shape is the same under both collations; only the source's declaration differs.
			const stamps: (string | undefined)[] = [];
			for (const collation of ['binary', 'nocase']) {
				const db = new Database();
				dbs.push(db);
				await db.exec(`
					create table s (id integer primary key, v text collate ${collation});
					create materialized view m as select id from s where v = 'a';
				`);
				stamps.push(stampOf(db, 'm'));
			}
			expect(stamps[0]).to.be.a('string');
			expect(stamps[1]).to.be.a('string').and.not.equal(stamps[0]);
		});

		it('names a function that constant folding evaluated away', async () => {
			// `f(1)` is folded to a literal in the optimized plan; the rows still hold its value.
			const db = await open(d => d.createScalarFunction('f', { numArgs: 1, deterministic: true }, x => Number(x) + 1));
			await db.exec('create materialized view m as select id, v + f(1) as w from t');
			expect(stampOf(db, 'm')).to.equal(undefined);
		});
	});

	describe('staging on full re-derivation', () => {
		let db: Database;
		let module: StampKeepingMemoryModule;
		beforeEach(async () => {
			db = await withSource();
			module = new StampKeepingMemoryModule();
			db.registerModule('stamped', module);
		});
		afterEach(async () => { await db.close(); });

		it('commits the stamp with a create, and a rolled-back re-attach leaves it in place', async () => {
			await db.exec('create table m (id integer primary key, w integer) using stamped maintained as select id, v + 1 as w from t');
			const created = module.committedStamps.get('main.m');
			expect(created).to.be.a('string');
			expect(created).to.equal(stampOf(db, 'm'));

			await db.exec('begin');
			await db.exec('alter table m set maintained as select id, v + 2 as w from t');
			await db.exec('rollback');
			expect(module.committedStamps.get('main.m')).to.equal(created);

			await db.exec('alter table m set maintained as select id, v + 2 as w from t');
			const reattached = module.committedStamps.get('main.m');
			expect(reattached).to.be.a('string');
			expect(reattached).to.not.equal(created);
		});
	});

	describe('adopt on create (reopen over stored rows)', () => {
		const calls = { f: 0, g: 0 };
		const open: Database[] = [];
		afterEach(async () => { await Promise.all(open.splice(0).map(db => db.close())); });

		/** A Database over `disk`, with the counted body functions at `version`. `g` adds `offset`. */
		function reopen(disk: StampDisk, version = '1', offset = 1): { db: Database; module: StampKeepingMemoryModule } {
			const db = new Database();
			open.push(db);
			const module = new StampKeepingMemoryModule(disk);
			db.registerModule('stamped', module);
			db.createScalarFunction('f', { numArgs: 1, deterministic: true, version: '1' }, x => { calls.f++; return Number(x) + 1; });
			db.createScalarFunction('g', { numArgs: 1, deterministic: true, version }, x => { calls.g++; return Number(x) + offset; });
			calls.f = 0;
			calls.g = 0;
			return { db, module };
		}

		async function rows(db: Database, sql: string): Promise<Record<string, SqlValue>[]> {
			const out: Record<string, SqlValue>[] = [];
			for await (const row of db.eval(sql)) out.push(row);
			return out;
		}

		/** Runs `setup` on a fresh Database over a new disk, then copies its committed rows onto the disk. */
		async function storeOnce(setup: (db: Database, disk: StampDisk) => Promise<void>): Promise<StampDisk> {
			const disk = new StampDisk();
			const { db, module } = reopen(disk);
			await setup(db, disk);
			await module.snapshot(db);
			return disk;
		}

		const single = `
			create table t (id integer primary key, v integer) using stamped;
			create table m (id integer primary key, w any null) using stamped maintained as select id, g(v) as w from t;
		`;

		it('serves the stored rows without running the body, and re-runs it when a function version changes', async () => {
			const disk = await storeOnce(async db => {
				await db.exec(single);
				await db.exec('insert into t values (1, 10), (2, 20)');
			});
			const stored = disk.stamps.get('main.m');
			expect(stored).to.be.a('string');

			const second = reopen(disk);
			await second.db.exec(single);
			expect(calls.g).to.equal(0);
			expect(second.db.isMaintenanceLive('main', 'm')).to.equal(true);
			expect(await rows(second.db, 'select id, w from m order by id')).to.deep.equal([{ id: 1, w: 11 }, { id: 2, w: 21 }]);
			await second.db.exec('insert into t values (3, 30)');
			expect(await rows(second.db, 'select w from m where id = 3')).to.deep.equal([{ w: 31 }]);
			expect(disk.stamps.get('main.m')).to.equal(stored);

			const third = reopen(disk, '2');
			await third.db.exec(single);
			expect(calls.g).to.be.greaterThan(0);
			expect(disk.stamps.get('main.m')).to.be.a('string').and.not.equal(stored);
		});

		it('recomputes rows stored under the edition before the current one, and keeps those of the current one', async () => {
			// A row the body would not produce shows whether the reopen served the stored rows.
			const planted = { id: 99, w: 99 };
			const produced = { id: 1, w: 11 };
			for (const [edition, expected] of [
				[BUILTIN_SEMANTICS_EDITION, [produced, planted]],
				[BUILTIN_SEMANTICS_EDITION - 1, [produced]],
			] as const) {
				const disk = await storeOnce(async db => {
					await db.exec(single);
					await db.exec('insert into t values (1, 10)');
				});
				const current = disk.stamps.get('main.m')!;
				disk.rows.get('main.m')!.push([planted.id, planted.w]);
				disk.stamps.set('main.m', JSON.stringify({ ...JSON.parse(current), edition }));

				const { db } = reopen(disk);
				await db.exec(single);
				expect(await rows(db, 'select id, w from m order by id'), `edition ${edition}`).to.deep.equal(expected);
				expect(disk.stamps.get('main.m')).to.equal(current);
			}
		});

		it('re-runs the body of a table that went stale before the reopen', async () => {
			// The inner join is eliminated through the verified foreign key, so `p` is not a source;
			// an unchecked orphan makes the key unverified, which brings the join back and marks `m` stale.
			const fkSchema = `
				create table p (id integer primary key) using stamped;
				create table c (id integer primary key, pid integer not null references p(id), v integer) using stamped;
				create table m (id integer primary key, w any null) using stamped
					maintained as select c.id, g(c.v) as w from c join p on p.id = c.pid;
			`;
			const disk = await storeOnce(async (db, stored) => {
				await db.exec(fkSchema);
				await db.exec('insert into p values (1); insert into c values (1, 1, 10)');
				expect(stored.stamps.has('main.m')).to.equal(true);
				await db.exec('pragma foreign_keys = off');
				await db.exec('insert into c values (2, 99, 20)');
				expect(db.isMaintenanceLive('main', 'm')).to.equal(false);
			});
			expect(disk.stamps.has('main.m')).to.equal(false);

			const second = reopen(disk);
			await second.db.exec(fkSchema);
			expect(calls.g).to.be.greaterThan(0);
		});

		it('adopts a chain declared in one transaction, and re-derives past an upstream that changed in it', async () => {
			const chain = `
				create table t (id integer primary key, v integer) using stamped;
				create table b (id integer primary key, w any null) using stamped maintained as select id, g(v) as w from t;
				create table c (id integer primary key, x any null) using stamped maintained as select id, f(w) as x from b;
			`;
			const declare = async (db: Database) => { await db.exec(`begin; ${chain} commit;`); };
			const disk = await storeOnce(async db => {
				await db.exec(chain);
				await db.exec('insert into t values (1, 10)');
			});

			const second = reopen(disk);
			await declare(second.db);
			expect(calls).to.deep.equal({ f: 0, g: 0 });

			// `b` re-derives with changed rows in the same transaction: `c`'s stored stamp still matches
			// (its own definition and functions are unchanged), so only `b`'s pending write stops the adopt.
			const third = reopen(disk, '2', 100);
			await declare(third.db);
			expect(calls.f).to.be.greaterThan(0);
			expect(await rows(third.db, 'select x from c')).to.deep.equal([{ x: 111 }]);
		});

		it('leaves a foreign key unverified over stored rows it adopts with foreign_keys off', async () => {
			// The parent is not a body source, so the stamp says nothing about its rows.
			const fkSchema = `
				create table p (id integer primary key) using stamped;
				create table s (id integer primary key, pid integer) using stamped;
				create table m (id integer primary key, pid integer null references p(id)) using stamped
					maintained as select id, cast(g(pid) as integer) as pid from s;
			`;
			const disk = await storeOnce(async db => {
				await db.exec(fkSchema);
				await db.exec('insert into p values (2); insert into s values (1, 1)');
			});

			const second = reopen(disk);
			await second.db.exec('pragma foreign_keys = off');
			await second.db.exec(fkSchema);
			expect(calls.g).to.equal(0);
			expect(await rows(second.db, `select verified from foreign_key_info('m')`)).to.deep.equal([{ verified: 0 }]);
		});
	});

	it('isMaintenanceLive follows staleness and refresh', async () => {
		const db = await withSource();
		try {
			await db.exec('create materialized view mv as select * from t');
			expect(db.isMaintenanceLive('main', 'mv')).to.equal(true);
			await db.exec('alter table t add column z integer default 0');
			expect(db.isMaintenanceLive('main', 'mv')).to.equal(false);
			await db.exec('refresh materialized view mv');
			expect(db.isMaintenanceLive('main', 'mv')).to.equal(true);
		} finally {
			await db.close();
		}
	});
});
