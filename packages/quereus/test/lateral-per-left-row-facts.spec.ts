/**
 * A join's right side that is evaluated once per left row contributes no keys and no
 * functional dependencies of its own (docs/invariants.md § OPT-066).
 *
 * `test/logic/03.5.2-lateral-facts-hold-per-left-row.sqllogic` covers the shapes plain SQL
 * can produce. Here: a function that declares a key, which needs registering, and the keys
 * a join reports, which SQL does not show.
 */

import { expect } from 'chai';
import { Database } from '../src/core/database.js';
import { createTableValuedFunction } from '../src/func/registration.js';
import type { Row, SqlValue } from '../src/common/types.js';
import { INTEGER_TYPE, TEXT_TYPE } from '../src/types/builtin-types.js';
import type { PlanNode, RelationalPlanNode } from '../src/planner/nodes/plan-node.js';
import { JoinNode } from '../src/planner/nodes/join-node.js';
import { IndexSeekNode } from '../src/planner/nodes/table-access-nodes.js';
import { keysOf } from '../src/planner/util/fd-utils.js';

/** `items(j)`: the `[v, k, tag]` rows of a JSON array, declaring `k` unique within one call. */
const items = createTableValuedFunction(
	{
		name: 'items',
		numArgs: 1,
		deterministic: true,
		returnType: {
			typeClass: 'relation',
			isReadOnly: true,
			isSet: true,
			columns: [
				{ name: 'v', type: { typeClass: 'scalar', logicalType: TEXT_TYPE, nullable: false, isReadOnly: true }, generated: true },
				{ name: 'k', type: { typeClass: 'scalar', logicalType: INTEGER_TYPE, nullable: false, isReadOnly: true }, generated: true },
				{ name: 'tag', type: { typeClass: 'scalar', logicalType: INTEGER_TYPE, nullable: false, isReadOnly: true }, generated: true },
			],
			keys: [],
			rowConstraints: [],
		},
		relationalAdvertisement: { keys: [[{ index: 1 }]] },
	},
	async function* (json: SqlValue): AsyncIterable<Row> {
		yield* JSON.parse(json as string) as Row[];
	},
);

function findNode<T extends PlanNode>(root: PlanNode, ctor: new (...args: never[]) => T): T | undefined {
	const stack: PlanNode[] = [root];
	while (stack.length > 0) {
		const node = stack.pop()!;
		if (node instanceof ctor) return node;
		stack.push(...node.getChildren());
	}
	return undefined;
}

describe('facts of a right side evaluated per left row', () => {
	let db: Database;

	beforeEach(() => { db = new Database(); });
	afterEach(async () => { await db.close(); });

	async function rows(sql: string): Promise<SqlValue[][]> {
		const out: SqlValue[][] = [];
		for await (const row of db.eval(sql)) out.push(Object.values(row));
		return out;
	}

	describe('a function that declares a key', () => {
		beforeEach(async () => {
			db.registerFunction(items);
			await db.exec(`
				create table P (id integer primary key, g integer, j text) using memory;
				insert into P values
					(1, 7, '[["b",10,1],["x",11,1]]'),
					(2, 7, '[["a",10,2],["y",12,2]]'),
					(3, 8, '[["b",10,3]]');
			`);
		});

		it('groups by every column, not the declared key alone', async () => {
			const result = await rows('select s.v, s.k, count(*) from P cross join lateral items(P.j) s group by s.v, s.k');
			expect(result).to.have.deep.members([['b', 10, 2], ['a', 10, 1], ['x', 11, 1], ['y', 12, 1]]);
		});

		it('orders by the columns after the declared key', async () => {
			expect(await rows('select s.k, s.v from P cross join lateral items(P.j) s order by s.k, s.v'))
				.to.deep.equal([[10, 'a'], [10, 'b'], [10, 'b'], [11, 'x'], [12, 'y']]);
		});

		it('keeps distinct on the declared key when the join condition covers the left key', async () => {
			const result = await rows('select distinct s.k from P join lateral items(P.j) s on s.tag = P.id');
			expect(result).to.have.deep.members([[10], [11], [12]]);
		});

		it('still keys a materialized view on the left key plus the declared key', async () => {
			await db.exec(`
				create materialized view M as
				select P.id, s.k, s.v from P cross join lateral items(P.j) s;
			`);
			const backing = db.schemaManager.getTable('main', 'M')!;
			expect(backing.primaryKeyDefinition.map(c => backing.columns[c.index].name)).to.deep.equal(['id', 'k']);
		});
	});

	it('an index-nested-loop join keeps the key of the table it seeks', async () => {
		// The seek reads the left row, but only to choose which rows of `c` to return.
		await db.exec(`
			create table p (id integer primary key, name text) using memory;
			create table c (id integer primary key, pid integer) using memory;
			create index c_pid on c (pid);
			insert into p select value, 'n' || value from generate_series(1, 5);
			insert into c select value, value % 600 from generate_series(1, 3000);
			analyze;
		`);
		const plan = db.getPlan('select c.id, p.name from p join c on c.pid = p.id');
		const join = findNode(plan, JoinNode);
		expect(join, 'planned as a nested loop').to.not.equal(undefined);
		expect(findNode(join!.right, IndexSeekNode), 'over an index seek on c').to.not.equal(undefined);

		const cId = join!.right.getAttributes().findIndex(a => a.name === 'id');
		expect(keysOf(join as RelationalPlanNode)).to.deep.include([join!.left.getAttributes().length + cId]);
	});
});
