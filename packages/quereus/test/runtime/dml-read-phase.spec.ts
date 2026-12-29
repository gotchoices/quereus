import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import type { Row, SqlValue } from '../../src/common/types.js';
import { JoinNode } from '../../src/planner/nodes/join-node.js';
import type { PlanNode } from '../../src/planner/nodes/plan-node.js';
import { TableReferenceNode } from '../../src/planner/nodes/reference.js';
import { SingleRowNode } from '../../src/planner/nodes/single-row.js';
import { SinkNode } from '../../src/planner/nodes/sink-node.js';
import { GlobalScope } from '../../src/planner/scopes/global.js';
import { separateReadPhase } from '../../src/runtime/emit/dml-read-phase.js';
import type { RuntimeContext } from '../../src/runtime/types.js';
import { MemoryTableModule } from '../../src/vtab/memory/module.js';

describe('UPDATE/DELETE read phase', () => {
	let db: Database;

	beforeEach(() => { db = new Database(); });
	afterEach(async () => { await db.close(); });

	async function evalRows(sql: string): Promise<Record<string, SqlValue>[]> {
		const rows: Record<string, SqlValue>[] = [];
		for await (const row of db.eval(sql)) rows.push(row);
		return rows;
	}

	async function errorOf(sql: string): Promise<string> {
		try {
			await db.exec(sql);
		} catch (error) {
			return (error as Error).message;
		}
		throw new Error(`expected an error from: ${sql}`);
	}

	it('reads a subquery answered from a materialized view over the target before writing', async () => {
		await db.exec(`
			create table t (id integer primary key, pos integer not null);
			insert into t values (1, 1), (2, 1), (3, 1);
			create materialized view positive as select id, pos from t where pos > 0;
		`);
		// Each write takes its row out of the view, so a scan opened after it misses that row.
		// The range condition keeps the plan from reading the view once into a hash table.
		const sql = `update t set pos = -id where exists (
			select 1 from (select id from t where pos > 0) p where p.id + 1 <= t.id and p.id + 1 >= t.id)`;
		const tablesRead: string[] = [];
		db.getPlan(sql).visit(node => {
			if (node instanceof TableReferenceNode) tablesRead.push(node.tableSchema.name);
		});
		expect(tablesRead, 'the subquery is answered from the view').to.include('positive');

		await db.exec(sql);

		expect(await evalRows('select id, pos from t order by id')).to.deep.equal([
			{ id: 1, pos: 1 }, { id: 2, pos: -2 }, { id: 3, pos: -3 },
		]);
	});

	it('still checks a self-referencing restricted delete between the writes', async () => {
		await db.exec(`
			pragma foreign_keys = true;
			create table node (id integer primary key, parent integer null references node(id) on delete restrict);
			create table doomed (id integer primary key);
			insert into node values (3, null);
			insert into node values (2, 3);
			insert into node values (1, 2);
			insert into doomed values (1), (2), (3);
		`);

		// Each child sorts before its parent, so it is gone when the parent is checked.
		await db.exec('delete from node where exists (select 1 from doomed d where d.id = node.id)');

		expect(await evalRows('select id from node')).to.deep.equal([]);
	});

	it('lets a declared FAIL at row 2 win over a read error at row 3', async () => {
		db.createScalarFunction('refuse_three', { numArgs: 1 }, (id: SqlValue) => {
			if (id === 3) throw new Error('read refused');
			return 0;
		});
		await db.exec(`
			create table t (id integer primary key, n integer check (n > 0) on conflict fail);
			create table src (id integer primary key, n integer);
			insert into t values (1, 1), (2, 1), (3, 1);
			insert into src values (1, 5), (2, -5), (3, 5);
		`);

		const message = await errorOf('update t set n = (select s.n from src s where s.id = t.id) + refuse_three(id)');

		expect(message).to.contain('CHECK');
		expect(await evalRows('select id, n from t order by id'), 'FAIL keeps row 1').to.deep.equal([
			{ id: 1, n: 5 }, { id: 2, n: 1 }, { id: 3, n: 1 },
		]);
	});

	it('streams a delete whose condition reads only the current row', async () => {
		const events: string[] = [];
		db.createScalarFunction('log_event', { numArgs: 2 }, (label: SqlValue, id: SqlValue) => {
			events.push(`${label}${id}`);
			return 1;
		});
		await db.exec(`
			create table t (id integer primary key);
			insert into t values (1), (2), (3);
		`);

		await evalRows(`delete from t where log_event('read', id) = 1 returning log_event('deleted', id) as logged`);

		expect(events.indexOf('deleted1')).to.be.greaterThan(-1);
		expect(events.indexOf('deleted1')).to.be.lessThan(events.indexOf('read3'));
	});

	describe('separateReadPhase', () => {
		/** Whether the wrapped `run` produced its last row before its first was passed on. */
		async function readsAhead(plan: PlanNode): Promise<boolean> {
			let produced = 0;
			async function* run(_ctx: RuntimeContext): AsyncIterable<Row> {
				for (const value of [1, 2, 3]) {
					produced++;
					yield [value];
				}
			}
			for await (const _row of separateReadPhase(plan, run)({} as RuntimeContext)) {
				return produced === 3;
			}
			throw new Error('no row');
		}

		it('reads ahead for one table reference below a join, and not without the join', async () => {
			await db.exec('create table t (id integer primary key)');
			const scope = new GlobalScope(db.schemaManager);
			const target = new TableReferenceNode(scope, db.schemaManager.findTable('t', 'main')!, new MemoryTableModule());
			const join = new JoinNode(scope, SingleRowNode.instance, target, 'cross');

			expect(await readsAhead(new SinkNode(scope, join, 'delete'))).to.equal(true);
			expect(await readsAhead(new SinkNode(scope, target, 'delete'))).to.equal(false);
		});
	});
});
