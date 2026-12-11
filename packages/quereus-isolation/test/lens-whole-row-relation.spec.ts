import { describe, it } from 'mocha';
import { expect } from 'chai';
import { Database, MemoryTableModule } from '@quereus/quereus';
import type { Database as Db, MappingAdvertisement, Schema } from '@quereus/quereus';
import { IsolationModule } from '../src/index.js';

/**
 * A default lens over an advertisement that names a whole-row relation
 * (`StorageShape.rowRelation`) addresses that one table, which is what makes it sound
 * behind this wrapper — and is why the wrapper forwards the field untouched
 * (`wireSchemaLifecycleForwards`).
 *
 * The wrapper stages each table's uncommitted writes in its own per-connection
 * overlay until commit, so a write to one table is NOT visible through another table's
 * overlay inside the same transaction. A design that wrote the whole table and read the
 * members back would therefore break here. Addressing the relation needs no such
 * coherence: the read, the write, the relation's own CHECK and the rollback are all one
 * table's overlay. The members' overlays are never involved — after a committed lens
 * insert `t_v` is still empty.
 */

/** `main.t` stored whole beside the members `t_id` / `t_v` of the same rows. */
class WholeRowAdvertisingModule extends MemoryTableModule {
	getMappingAdvertisements(_db: Db, _basis: Schema): readonly MappingAdvertisement[] {
		return [{
			id: 't_id',
			logicalTable: 't',
			role: 'primary-storage',
			storage: {
				anchorRelationId: 't_id',
				members: [
					{
						relationId: 't_id',
						relation: { schema: 'main', table: 't_id' },
						presence: 'mandatory',
						columns: [{ logicalColumn: 'id', basisExpr: { type: 'column', name: 'id' } }],
					},
					{
						relationId: 't_v',
						relation: { schema: 'main', table: 't_v' },
						presence: 'optional',
						columns: [{ logicalColumn: 'v', basisExpr: { type: 'column', name: 'value' } }],
					},
				],
				sharedKey: {
					kind: 'logical-tuple',
					keyColumnsByRelation: new Map<string, readonly string[]>([['t_id', ['id']], ['t_v', ['id']]]),
				},
				rowRelation: { schema: 'main', table: 't' },
			},
		}];
	}
}

async function rows(db: Database, sql: string): Promise<Array<Record<string, unknown>>> {
	const out: Array<Record<string, unknown>> = [];
	for await (const r of db.eval(sql)) out.push(r as Record<string, unknown>);
	return out;
}

describe('IsolationModule whole-row relation lens', () => {
	it('reads back, checks and rolls back a lens write inside a transaction', async () => {
		const db = new Database();
		db.registerModule('isolated', new IsolationModule({ underlying: new WholeRowAdvertisingModule() }));
		try {
			await db.exec('create table t (id integer primary key, v integer, constraint v_pos check (v > 0)) using isolated');
			await db.exec('create table t_id (id integer primary key) using isolated');
			await db.exec('create table t_v (id integer primary key, value integer) using isolated');
			await db.exec('declare logical schema app { table t { id integer primary key, v integer } }');
			await db.exec('declare lens for app over main { }');
			await db.exec('apply schema app');

			await db.exec('begin');
			await db.exec('insert into app.t (id, v) values (1, 10)');
			expect(await rows(db, 'select id, v from app.t order by id')).to.deep.equal([{ id: 1, v: 10 }]);

			let threw = false;
			try {
				await db.exec('insert into app.t (id, v) values (2, -1)');
			} catch (e) {
				threw = true;
				expect(e instanceof Error ? e.message : String(e)).to.match(/CHECK constraint failed: v_pos/);
			}
			expect(threw, 'the relation CHECK refuses the lens write').to.be.true;

			await db.exec('rollback');
			expect(await rows(db, 'select id, v from app.t order by id')).to.deep.equal([]);

			await db.exec('insert into app.t (id, v) values (3, 30)');
			expect(await rows(db, 'select id, v from main.t order by id')).to.deep.equal([{ id: 3, v: 30 }]);
			expect(await rows(db, 'select id, value from main.t_v order by id')).to.deep.equal([]);
		} finally {
			await db.close();
		}
	});
});
