import { expect } from 'chai';
import { Database } from '../src/core/database.js';
import type { Statement } from '../src/core/statement.js';
import { ConflictResolution } from '../src/common/constants.js';
import type { SqlValue } from '../src/common/types.js';
import { collectTableReferences } from '../src/planner/analysis/relation-key.js';
import { isBehindSources } from '../src/schema/derivation.js';
import { installCommitStall, settleMacrotasks } from '../src/vtab/test-support/commit-stall.js';
import { NdTreeModule, ndTreeAdvertisement, registerNdTreeFixture } from './vtab/test-nd-tree-module.js';

/**
 * `Database.markMaterializedViewBehind` — a host says a materialized view's stored rows are missing
 * source changes the engine never saw. Reads then go through the body until a refresh
 * (docs/mv-ingestion.md § Marking a view behind its sources).
 */
describe('Database.markMaterializedViewBehind', () => {
	const EXACT = 'select g, h, sum(v) as s from t group by g, h order by g, h';
	const ROLLUP = 'select g, sum(v) as s from t group by g order by g';

	let db: Database;
	beforeEach(async () => {
		db = new Database();
		await db.exec(`
			create table t (id integer primary key, g integer not null, h integer not null, v integer not null);
			insert into t values (1, 1, 1, 10), (2, 1, 2, 20), (3, 2, 1, 5);
			create materialized view totals as select g, h, sum(v) as s from t group by g, h;
			create materialized view copy as select id, v from t;
		`);
	});
	afterEach(async () => { await db.close(); });

	async function readAll(source: string | Statement): Promise<Record<string, SqlValue>[]> {
		const rows: Record<string, SqlValue>[] = [];
		for await (const row of typeof source === 'string' ? db.eval(source) : source.all()) rows.push({ ...row });
		return rows;
	}

	/** Commits a row to a table's module without the engine seeing it, as another machine's write. */
	async function foreignInsert(tableName: string, values: SqlValue[]): Promise<void> {
		const table = db.schemaManager.getTable('main', tableName)!;
		const { module, auxData } = db._getVtabModule(table.vtabModuleName)!;
		const vtab = await module.connect(db, auxData, table.vtabModuleName, 'main', tableName, {}, table);
		await vtab.update!({ operation: 'insert', values, onConflict: ConflictResolution.ABORT });
		await db.exec('begin; commit');
	}

	/** Names of the tables a statement's plan scans. */
	function tablesRead(source: string | Statement): string[] {
		const plan = typeof source === 'string' ? db.getPlan(source) : source.compile();
		return [...new Set([...collectTableReferences(plan).values()].map(ref => ref.node.tableSchema.name))].sort();
	}

	function isBehind(name: string): boolean {
		return isBehindSources(db.schemaManager.getMaintainedTable('main', name)!.derivation);
	}

	async function errorOf(action: () => unknown): Promise<string> {
		try { await action(); } catch (e) { return (e as Error).message; }
		return 'no error';
	}

	it('answers direct reads, the exact body and a rollup from the source, for statements prepared before the mark too', async () => {
		const queries = ['select g, h, s from totals order by g, h', EXACT, ROLLUP];
		const prepared = queries.map(sql => db.prepare(sql));
		for (const stmt of prepared) {
			await readAll(stmt);
			expect(tablesRead(stmt), stmt.originalSql).to.deep.equal(['totals']);
		}

		await foreignInsert('t', [4, 2, 1, 100]);
		expect(db.markMaterializedViewBehind('main', 'TOTALS')).to.deep.equal([{ schemaName: 'main', name: 'totals' }]);
		expect(db.isMaintenanceLive('main', 'totals')).to.equal(false);

		const groups = [{ g: 1, h: 1, s: 10 }, { g: 1, h: 2, s: 20 }, { g: 2, h: 1, s: 105 }];
		const expected = [groups, groups, [{ g: 1, s: 30 }, { g: 2, s: 105 }]];
		for (const [i, sql] of queries.entries()) {
			expect(await readAll(sql), `fresh: ${sql}`).to.deep.equal(expected[i]);
			expect(await readAll(prepared[i]), `prepared: ${sql}`).to.deep.equal(expected[i]);
			await prepared[i].finalize();
		}
		expect(await readAll('select totals.* from totals where g = 2')).to.deep.equal([{ g: 2, h: 1, s: 105 }]);
	});

	it('a refresh ends the state: reads and rewrites use the stored rows again and later writes are maintained', async () => {
		await foreignInsert('t', [4, 2, 1, 100]);
		db.markMaterializedViewBehind('main', 'totals');
		const direct = db.prepare('select s from totals where g = 2');
		const body = db.prepare(EXACT);
		for (const stmt of [direct, body]) {
			await readAll(stmt);
			expect(tablesRead(stmt)).to.deep.equal(['t']);
		}

		await db.exec('refresh materialized view totals');
		expect(db.isMaintenanceLive('main', 'totals')).to.equal(true);
		for (const stmt of [direct, body]) expect(tablesRead(stmt), stmt.originalSql).to.deep.equal(['totals']);
		await db.exec('insert into t values (5, 2, 1, 1000)');
		expect(await readAll(direct)).to.deep.equal([{ s: 1105 }]);
		await direct.finalize();
		await body.finalize();
	});

	it('a mark set while a refresh is reading the source outlasts that refresh', async () => {
		let mark = false;
		db.createScalarFunction('seen', { numArgs: 1, deterministic: true }, (v: SqlValue) => {
			if (mark) db.markMaterializedViewBehind('main', 'w');
			mark = false;
			return v;
		});
		await db.exec('create materialized view w as select id, seen(v) as v from t');
		for (const alreadyBehind of [false, true]) {
			if (alreadyBehind) db.markMaterializedViewBehind('main', 'w');
			mark = true;
			await db.exec('refresh materialized view w');
			expect(mark, 'the hook ran').to.equal(false);
			expect(isBehind('w'), `alreadyBehind=${alreadyBehind}`).to.equal(true);
			expect(db.isMaintenanceLive('main', 'w')).to.equal(false);
			const id = alreadyBehind ? 11 : 10;
			await foreignInsert('t', [id, 3, 1, 7]);
			expect(await readAll(`select v from w where id = ${id}`)).to.deep.equal([{ v: 7 }]);
			await db.exec('refresh materialized view w');
			expect(isBehind('w')).to.equal(false);
		}
	});

	it('a rolled-back refresh leaves the view behind, not stale', async () => {
		await foreignInsert('t', [4, 2, 1, 100]);
		db.markMaterializedViewBehind('main', 'copy');
		await db.exec('begin; refresh materialized view copy');
		expect(isBehind('copy')).to.equal(false);
		await db.exec('rollback');
		expect(isBehind('copy')).to.equal(true);
		expect(db.schemaManager.getMaintainedTable('main', 'copy')!.derivation.stale).to.equal(false);
		expect(db.isMaintenanceLive('main', 'copy')).to.equal(false);
		expect(await readAll('select v from copy where id = 4')).to.deep.equal([{ v: 100 }]);
	});

	it('a mutex-free committed read does not see the old rows of a view whose refresh is still committing', async () => {
		await db.close();
		db = new Database();
		const stall = installCommitStall(db);
		await db.exec('create table t (id integer primary key, v integer not null); create materialized view copy as select id, v from t');
		await foreignInsert('t', [1, 100]);
		db.markMaterializedViewBehind('main', 'copy');

		const parked = stall.arm();
		const refresh = db.exec('refresh materialized view copy');
		await parked;
		const read = db.get('select v from copy where id = 1', undefined, { readConcurrency: 'committed' });
		await settleMacrotasks();
		stall.release();
		await refresh;
		expect(await read).to.deep.equal({ v: 100 });
	});

	it('covers the views that read the marked one, which can only be refreshed after it', async () => {
		await db.exec('create materialized view big as select id, v from copy where v >= 10');
		await foreignInsert('t', [4, 2, 1, 100]);
		const names = [{ schemaName: 'main', name: 'copy' }, { schemaName: 'main', name: 'big' }];
		expect(db.markMaterializedViewBehind('main', 'copy')).to.deep.equal(names);
		expect(db.markMaterializedViewBehind('main', 'copy'), 'already behind').to.deep.equal(names);
		expect(await readAll('select id from copy order by id')).to.deep.equal([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
		expect(await readAll('select id from big order by id')).to.deep.equal([{ id: 1 }, { id: 2 }, { id: 4 }]);

		expect(await errorOf(() => db.exec('refresh materialized view big'))).to.contain(`refresh 'main.copy' first`);
		await db.refreshAllMaterializedViews();
		for (const name of ['copy', 'big']) {
			expect(db.isMaintenanceLive('main', name), name).to.equal(true);
			expect(tablesRead(`select * from ${name}`)).to.deep.equal([name]);
		}
		expect(await readAll('select id from big order by id')).to.deep.equal([{ id: 1 }, { id: 2 }, { id: 4 }]);
	});

	it('the sweep skips the readers of a view marked again while it runs', async () => {
		await db.exec('create materialized view big as select id, v from copy where v >= 10');
		db.markMaterializedViewBehind('main', 'copy');
		const unsubscribe = db.schemaManager.getChangeNotifier().addListener(event => {
			if (event.type === 'materialized_view_refreshed' && event.objectName === 'copy') db.markMaterializedViewBehind('main', 'copy');
		});
		const refreshed = await db.refreshAllMaterializedViews();
		unsubscribe();
		expect(refreshed.map(view => view.name).sort()).to.deep.equal(['copy', 'totals']);
		await foreignInsert('t', [4, 2, 1, 100]);
		expect(await readAll('select id from big order by id')).to.deep.equal([{ id: 1 }, { id: 2 }, { id: 4 }]);
	});

	it('a view created or re-attached over one that is behind is behind as well', async () => {
		await db.exec('create materialized view other as select id, v from t where v > 1000');
		await foreignInsert('t', [4, 2, 1, 100]);
		db.markMaterializedViewBehind('main', 'copy');
		await db.exec('create materialized view big as select id, v from copy where v >= 10');
		await db.exec('alter table other set maintained as select id, v from copy where v >= 10');
		for (const name of ['big', 'other']) {
			expect(isBehind(name), name).to.equal(true);
			expect(db.isMaintenanceLive('main', name), name).to.equal(false);
			await foreignInsert('t', [name === 'big' ? 5 : 6, 2, 1, 50]);
		}
		expect(await readAll('select id from big order by id')).to.deep.equal([{ id: 1 }, { id: 2 }, { id: 4 }, { id: 5 }, { id: 6 }]);
		expect(await readAll('select id from other order by id')).to.deep.equal([{ id: 1 }, { id: 2 }, { id: 4 }, { id: 5 }, { id: 6 }]);
	});

	it('a failed re-attach leaves the mark as it was', async () => {
		await db.exec(`
			create table low (id integer primary key, v integer not null, check (v < 15));
			alter table low set maintained as select id, v from t where v < 15;
		`);
		const reattach = (): Promise<string> =>
			errorOf(() => db.exec('alter table low set maintained as select id, v from copy'));

		db.markMaterializedViewBehind('main', 'copy');
		expect(await reattach()).to.contain('CHECK');
		expect(isBehind('low'), 'not behind before').to.equal(false);
		expect(db.isMaintenanceLive('main', 'low')).to.equal(true);

		db.markMaterializedViewBehind('main', 'low');
		expect(await reattach()).to.contain('CHECK');
		expect(isBehind('low'), 'behind before').to.equal(true);
		expect(db.isMaintenanceLive('main', 'low')).to.equal(false);
	});

	it('reports the staleness error once the body no longer compiles, and follows a source rename', async () => {
		await foreignInsert('t', [4, 2, 1, 100]);
		db.markMaterializedViewBehind('main', 'copy');
		await db.exec('alter table t rename column v to w');
		expect(isBehind('copy')).to.equal(true);
		const followed = db.schemaManager.getTable('main', 'copy')!.columns[1].name;
		expect(await readAll(`select ${followed} as x from copy where id = 4`)).to.deep.equal([{ x: 100 }]);

		await db.exec('drop materialized view totals');
		await db.exec('alter table t drop column w');
		expect(await errorOf(() => readAll('select * from copy'))).to.contain('is stale; a source changed in an incompatible way');
	});

	it('a select being iterated when the mark arrives finishes', async () => {
		const seen: SqlValue[] = [];
		for await (const row of db.eval('select id from copy order by id')) {
			if (seen.length === 0) db.markMaterializedViewBehind('main', 'copy');
			seen.push(row.id as SqlValue);
		}
		expect(seen).to.deep.equal([1, 2, 3]);
	});

	it('a mark set while a write is being maintained lets the write finish', async () => {
		let mark = false;
		db.createScalarFunction('seen', { numArgs: 1, deterministic: true }, (v: SqlValue) => {
			if (mark) for (const name of ['totals', 'copy', 'a', 'c']) db.markMaterializedViewBehind('main', name);
			mark = false;
			return v;
		});
		// Each is rebuilt whole at the end of the statement, `b` in a round after `a`.
		await db.exec(`
			create materialized view a as select id, row_number() over (order by v) as rn from t;
			create materialized view b as select id, row_number() over (order by rn) as rn from a;
			create materialized view c as select id, row_number() over (order by seen(v)) as rn from t;
		`);
		mark = true;
		await db.exec('insert into t values (4, 2, 1, 1)');
		expect(mark, 'the hook ran').to.equal(false);
		expect(await readAll('select id from b order by rn')).to.deep.equal([{ id: 4 }, { id: 3 }, { id: 1 }, { id: 2 }]);
	});

	it('a lens does not route a predicate through an auxiliary view that is behind', async () => {
		const module = new NdTreeModule();
		module.ads = [ndTreeAdvertisement()];
		db.registerModule('ndtree', module);
		registerNdTreeFixture(db);
		await db.exec(`
			create table Spatial (id integer primary key, coord integer not null) using ndtree;
			insert into Spatial values (1, 100), (2, 200);
			create materialized view Spatial_nd as select id, coord from Spatial;
			declare logical schema x { table Spatial { id integer primary key, coord integer not null } }
			apply schema x;
		`);
		const stmt = db.prepare('select id from x.Spatial where nd_contains(coord, 100) order by id');
		expect(await readAll(stmt)).to.deep.equal([{ id: 1 }]);
		expect(tablesRead(stmt)).to.include('Spatial_nd');

		await foreignInsert('Spatial', [3, 100]);
		db.markMaterializedViewBehind('main', 'Spatial_nd');
		expect(await readAll(stmt)).to.deep.equal([{ id: 1 }, { id: 3 }]);
		await db.exec('refresh materialized view Spatial_nd');
		expect(await readAll(stmt)).to.deep.equal([{ id: 1 }, { id: 3 }]);
		expect(tablesRead(stmt), 'routed again').to.include('Spatial_nd');
		await stmt.finalize();
	});

	it('a refresh whose rows break the view\'s own CHECK or foreign key fails and leaves it behind', async () => {
		await db.exec(`
			create table parent (id integer primary key);
			insert into parent values (1), (2), (3);
			create table checked (id integer primary key, v integer not null, check (v < 50)) maintained as select id, v from t;
			create table child (id integer primary key references parent(id), v integer not null) maintained as select id, v from t;
		`);
		await foreignInsert('t', [4, 2, 1, 100]);
		for (const name of ['checked', 'child']) {
			db.markMaterializedViewBehind('main', name);
			expect(await errorOf(() => db.exec(`refresh materialized view ${name}`)), name).to.contain(`main.${name}`);
			expect(isBehind(name), name).to.equal(true);
			expect(db.isMaintenanceLive('main', name), name).to.equal(false);
		}
	});

	it('a watch on the view survives the mark and fires when the host reports the source changed', async () => {
		const events: unknown[] = [];
		const stmt = db.prepare('select * from copy');
		const watch = db.watch(stmt.getChangeScope(), e => { events.push(e); });
		await foreignInsert('t', [4, 2, 1, 100]);
		db.markMaterializedViewBehind('main', 'copy');
		expect(events, 'the mark itself fires nothing').to.have.length(0);
		await db.notifyExternalChange('t');
		expect(events).to.have.length(1);
		watch.unsubscribe();
		await stmt.finalize();
	});

	it('refuses a name that is not a materialized view', async () => {
		expect(await errorOf(() => db.markMaterializedViewBehind('main', 't'))).to.equal(`'t' is a table, not a materialized view`);
		expect(await errorOf(() => db.markMaterializedViewBehind('main', 'nope'))).to.equal('no such materialized view: nope');
	});
});
