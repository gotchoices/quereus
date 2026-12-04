import { expect } from 'chai';
import { Database } from '../src/index.js';
import { computeDerivationStamp } from '../src/schema/derivation-stamp.js';
import { deriveBackingShape } from '../src/runtime/emit/materialized-view-helpers.js';
import { astToString } from '../src/emit/ast-stringify.js';
import { StampKeepingMemoryModule } from './util/stamp-keeping-module.js';

/**
 * The derivation stamp (docs/mv-backing-host.md § Derivation stamp): what a maintained table's
 * stored rows were computed from, staged on the backing connection by every full re-derivation
 * so a storage module can reuse the rows on a later open.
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
