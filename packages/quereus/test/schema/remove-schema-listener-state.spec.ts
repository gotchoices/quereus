/**
 * `SchemaManager.removeSchema` (the host-side DETACH) empties a schema without firing
 * per-object events, so every consumer that keys state by the lowercased `schema.table`
 * string — or that invalidates on per-object events alone — would keep that state and
 * match it by name against whatever takes the name next. It announces one whole-schema
 * `schema_removed` instead; these are the defects that event fixes.
 */

import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import { MemoryTableModule } from '../../src/vtab/memory/module.js';
import { getAssertionHoistedConstraints } from '../../src/planner/analysis/assertion-hoist-cache.js';
import type { ChangeScope, WatchEvent } from '../../src/index.js';

function fullWatch(schema: string, table: string): ChangeScope {
	return {
		watches: [{ table: { schema, table }, columns: 'all', scope: { kind: 'full' } }],
		nonDeterministicSources: [],
		unboundParameters: [],
	};
}

describe('removeSchema forgets its tables\' listener state', () => {
	let db: Database;

	beforeEach(() => {
		db = new Database();
	});

	afterEach(async () => {
		await db.close();
	});

	it('forgets a removed schema table entry and its armed refresh', async () => {
		db.setOption('auto_analyze_min_mutations', 3);
		db.schemaManager.addSchema('s');
		await db.exec('create table s.t (id integer primary key, v integer)');
		await db.exec('insert into s.t values (1, 10), (2, 20), (3, 30)');

		const before = db._autoAnalyze.getEntry('s.t');
		expect(before, 'the commit must have armed a crossing for s.t').to.not.be.undefined;
		expect(before!.timer, 'a refresh must be armed').to.not.be.undefined;

		db.schemaManager.removeSchema('s');

		expect(db._autoAnalyze.getEntry('s.t'), 's.t must not outlive its schema').to.be.undefined;
		expect(db._autoAnalyze.trackedTables(), 'nothing tracked after the removal').to.deep.equal([]);
	});

	// The re-added schema needs a second module instance: the memory module keeps its own
	// tables across a schema removal, so re-creating `s.t` on the first one collides — see
	// backlog bug-detached-schema-keeps-its-memory-tables.
	it('disposes a change subscription whose table left with its schema', async () => {
		db.schemaManager.addSchema('s');
		await db.exec('create table s.t (id integer primary key, v text) using memory');
		const events: WatchEvent[] = [];
		const sub = db.watch(fullWatch('s', 't'), e => { events.push(e); });
		await db.exec(`insert into s.t values (1, 'a')`);
		expect(events, 'baseline fire').to.have.length(1);

		db.schemaManager.removeSchema('s');
		db.schemaManager.addSchema('s');
		db.registerModule('store2', new MemoryTableModule());
		await db.exec('create table s.t (id integer primary key, v text) using store2');
		await db.exec(`insert into s.t values (9, 'z')`);
		expect(events, 'must not fire for the new schema table').to.have.length(1);
		sub.unsubscribe();
	});

	// An assertion's target table may live in ANOTHER schema, so its hoisted optimizer
	// facts sit on a table record the removal never touches. Observed before this arm:
	// with `s.eq_ab` asserting a = b on `main.ta`, detaching `s` and then storing (5, 9)
	// made `select a, b from ta where b = 9` answer no rows — the stored row folded away
	// against a predicate nothing enforced any more. `drop assertion s.eq_ab` instead of
	// the detach returned it, which is the behaviour this pins.
	it('forgets the optimizer facts hoisted from a removed schema\'s assertion', async () => {
		await db.exec('create table ta (a integer, b integer, c integer)');
		db.schemaManager.addSchema('s');
		await db.exec('create assertion s.eq_ab check (not exists (select 1 from main.ta where a <> b))');
		await db.exec('insert into ta values (1, 1, 10)');

		const table = db.schemaManager._findTable('ta', 'main')!;
		const before = getAssertionHoistedConstraints(db.schemaManager, table);
		expect(before.fds, 'the assertion must hoist facts onto main.ta').to.have.length.greaterThan(0);

		db.schemaManager.removeSchema('s');

		const after = getAssertionHoistedConstraints(db.schemaManager, table);
		expect(after.fds, 'no FD may outlive the assertion').to.have.length(0);
		expect(after.equivPairs, 'no equivalence may outlive it').to.have.length(0);
		expect(after.constantBindings, 'no constant binding may outlive it').to.have.length(0);
		expect(after.domainConstraints, 'no domain constraint may outlive it').to.have.length(0);
	});
});
