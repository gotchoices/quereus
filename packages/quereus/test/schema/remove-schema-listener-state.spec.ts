/**
 * `SchemaManager.removeSchema` (the host-side DETACH) empties a schema without firing
 * per-table events, so every listener that keys per-table state by the lowercased
 * `schema.table` string would keep that state and match it by name against whatever
 * takes the name next. It announces `schema_removed` instead; these are the two
 * defects that event fixes.
 */

import assert from 'node:assert';
import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import { MemoryTableModule } from '../../src/vtab/memory/module.js';
import type { ChangeScope } from '../../src/index.js';

function fullWatch(schema: string, table: string): ChangeScope {
	return {
		watches: [{ table: { schema, table }, columns: 'all', scope: { kind: 'full' } }],
		nonDeterministicSources: [],
		unboundParameters: [],
	};
}

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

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
		assert.ok(before, 'the commit must have armed a crossing for s.t');
		assert.ok(before.timer !== undefined, 'a refresh must be armed');

		db.schemaManager.removeSchema('s');

		assert.equal(db._autoAnalyze.getEntry('s.t'), undefined, 's.t must not outlive its schema');
		assert.deepEqual(db._autoAnalyze.trackedTables(), [], 'nothing tracked after the removal');
	});

	// The re-added schema needs a second module instance: the memory module keeps its own
	// tables across a schema removal, so re-creating `s.t` on the first one collides.
	it('disposes a change subscription whose table left with its schema', async () => {
		db.schemaManager.addSchema('s');
		await db.exec('create table s.t (id integer primary key, v text) using memory');
		let fired = 0;
		const sub = db.watch(fullWatch('s', 't'), async () => { fired++; });
		await db.exec(`insert into s.t values (1, 'a')`);
		await delay(20);
		expect(fired, 'baseline fire').to.equal(1);

		db.schemaManager.removeSchema('s');
		db.schemaManager.addSchema('s');
		db.registerModule('store2', new MemoryTableModule());
		await db.exec('create table s.t (id integer primary key, v text) using store2');
		await db.exec(`insert into s.t values (9, 'z')`);
		await delay(20);
		expect(fired, 'must not fire for the new schema table').to.equal(1);
		sub.unsubscribe();
	});
});
