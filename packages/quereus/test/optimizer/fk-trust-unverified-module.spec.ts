/**
 * Pins that a module marking every foreign key of its tables unverified gets what the retired
 * module-wide foreign-key flag gave it, and that a module removing parent rows out of the
 * engine's sight gets the same by marking the foreign keys that reference its table
 * (`getReferencingForeignKeys` + `setConstraintVerification`; docs/module-capabilities.md
 * § Constraint verification state). Both FK-existence producers — `lookupCoveringFK` and
 * `seedTableForeignKeyInds` (`planner/util/ind-utils.ts`, invariant OPT-059) — skip such a key,
 * so INNER join elimination, the semi-join fold and `atMostOne-inner` fan-out keep the join.
 * The at-most-one claim (`checkFkPkAlignment`) is not gated, so LEFT join elimination survives.
 * Per-FK suppression of the anti-join fold is pinned by `constraint-verification.spec.ts`.
 */

import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import { HighLatencyMemoryModule } from './high-latency-fixture.js';
import { lookupCoveringFK, seedTableForeignKeyInds } from '../../src/planner/util/ind-utils.js';
import type { TableSchema } from '../../src/schema/table.js';
import type { SqlValue } from '../../src/common/types.js';
import { UnverifiedMemoryModule } from '../util/unverified-module.js';

type ResultRow = Record<string, SqlValue>;

interface PlanRow {
	node_type: string;
	op: string;
	detail: string;
	properties: string | null;
	physical: string | null;
}

const JOIN_OPS = new Set([
	'JOIN',
	'HASHJOIN',
	'MERGEJOIN',
	'NESTEDLOOPJOIN',
	'BLOOMJOIN',
	'ASOFSCAN',
]);

/** Every foreign key unverified; NOT NULL and CHECKs left as declared. */
function unverifiedForeignKeysModule(): UnverifiedMemoryModule {
	return new UnverifiedMemoryModule({ notNull: false, checks: false });
}

describe('FK existence from a module that marks its foreign keys unverified', () => {
	let db: Database;

	beforeEach(() => {
		db = new Database();
		db.registerModule('unverified', unverifiedForeignKeysModule());
	});

	afterEach(async () => {
		await db.close();
	});

	async function planRows(sql: string): Promise<PlanRow[]> {
		const rows: PlanRow[] = [];
		for await (const r of db.eval(
			'SELECT node_type, op, detail, properties, physical FROM query_plan(?)',
			[sql],
		)) {
			rows.push(r as unknown as PlanRow);
		}
		return rows;
	}

	function joinCount(rows: readonly PlanRow[]): number {
		return rows.filter(r => JOIN_OPS.has(r.op)).length;
	}

	async function results(sql: string): Promise<ResultRow[]> {
		const rows: ResultRow[] = [];
		for await (const r of db.eval(sql)) rows.push(r);
		return rows;
	}

	/** Each foreign key of `table`, by name, mapped to whether it is verified now. */
	function foreignKeyStates(table: string): Record<string, boolean> {
		const fks = db.schemaManager.getTable('main', table)!.foreignKeys ?? [];
		return Object.fromEntries(fks.map(fk => [fk.name!, fk.unverified !== true]));
	}

	/**
	 * Stands in for a module that removed rows of `parent` where the engine could not see it:
	 * marks every foreign key that references `parent` unverified, on its child table.
	 */
	function parentRowsRemovedUnseen(parent: string): void {
		for (const { childTable, fk } of db.schemaManager.getReferencingForeignKeys('main', parent)) {
			db.schemaManager.setConstraintVerification(childTable.schemaName, childTable.name, {
				foreignKeys: { [fk.name!]: false },
			});
		}
	}

	/**
	 * Parents `par` and `sib` with one row each; child `chi` with a matched row (10) and a row
	 * (20) whose `pa` = 99 matches no `par` row, while both rows match `sib`. The orphan goes in
	 * with enforcement off, which marks the child's foreign keys unverified; each is then put
	 * back to the state it had before that write (verified on memory, unverified where the
	 * module reported it so), so a case differs from its memory control only by what was
	 * reported.
	 */
	async function setupParChi(childModuleName: string): Promise<void> {
		await db.exec('create table par (pid integer primary key)');
		await db.exec('create table sib (id integer primary key)');
		await db.exec(`create table chi (
			id integer primary key,
			pa integer not null references par(pid),
			sb integer not null references sib(id)
		) using ${childModuleName}`);
		await db.exec('insert into par values (1)');
		await db.exec('insert into sib values (1)');
		await db.exec('insert into chi values (10, 1, 1)');
		const before = foreignKeyStates('chi');
		await db.exec('pragma foreign_keys = false');
		await db.exec('insert into chi values (20, 99, 1)');
		await db.exec('pragma foreign_keys = true');
		db.schemaManager.setConstraintVerification('main', 'chi', { foreignKeys: before });
	}

	const innerQ = 'select c.id from chi c join par p on c.pa = p.pid';
	const siblingQ = 'select c.id from chi c join sib s on c.sb = s.id';
	const semiQ = 'select id from chi where exists (select 1 from par where par.pid = chi.pa)';

	describe('INNER join elimination', () => {
		it('control (memory, FK verified): join eliminated and the orphan leaks into the result', async () => {
			await setupParChi('memory');
			const rows = await planRows(innerQ);
			expect(joinCount(rows), `plan ops=${rows.map(r => r.op).join(',')}`).to.equal(0);
			// Pinned wrong answer: a real join would drop id=20. A verified FK over an
			// orphan nothing marked is what reporting the state exists to prevent.
			const out = await results(innerQ + ' order by c.id');
			expect(out.map(r => r.id)).to.deep.equal([10, 20]);
		});

		it('child module reports every FK unverified: join survives and the orphan is dropped', async () => {
			await setupParChi('unverified');
			const rows = await planRows(innerQ);
			expect(joinCount(rows), `plan ops=${rows.map(r => r.op).join(',')}`).to.be.greaterThan(0);
			const out = await results(innerQ + ' order by c.id');
			expect(out.map(r => r.id)).to.deep.equal([10]);
		});

		it('parent side marks the FKs referencing it: join survives, and a sibling FK still folds', async () => {
			await setupParChi('memory');
			parentRowsRemovedUnseen('par');
			const rows = await planRows(innerQ);
			expect(joinCount(rows), `plan ops=${rows.map(r => r.op).join(',')}`).to.be.greaterThan(0);
			const out = await results(innerQ + ' order by c.id');
			expect(out.map(r => r.id)).to.deep.equal([10]);

			const siblingRows = await planRows(siblingQ);
			expect(joinCount(siblingRows), `sibling plan ops=${siblingRows.map(r => r.op).join(',')}`).to.equal(0);
			const siblingOut = await results(siblingQ + ' order by c.id');
			expect(siblingOut.map(r => r.id)).to.deep.equal([10, 20]);
		});
	});

	describe('anti-over-suppression: the at-most-one claim is NOT gated', () => {
		it('every FK unverified: LEFT join with unreferenced right side still eliminates', async () => {
			// LEFT elimination rests on checkFkPkAlignment (≤1 match from the
			// parent PK being unique), not on the FK existence promise — orphans
			// cannot break it. If this fails, the gate leaked into
			// checkFkPkAlignment.
			await db.exec('create table customers (id integer primary key, name text)');
			await db.exec('create table orders (order_id integer primary key, customer_id integer not null references customers(id), total real) using unverified');
			await db.exec("insert into customers values (1, 'Acme')");
			await db.exec('pragma foreign_keys = false');
			await db.exec('insert into orders values (10, 1, 99.0), (11, 7, 49.5)');
			await db.exec('pragma foreign_keys = true');

			const q = 'select order_id, total from orders left join customers on orders.customer_id = customers.id';
			const rows = await planRows(q);
			expect(joinCount(rows), `plan ops=${rows.map(r => r.op).join(',')}`).to.equal(0);
			// LEFT preserves the orphan row — elimination is answer-preserving here.
			const out = await results(q + ' order by order_id');
			expect(out.map(r => r.order_id)).to.deep.equal([10, 11]);
		});
	});

	describe('semi-join FK trivialization', () => {
		it('control (memory, FK verified): semi-join dropped — the orphan passes EXISTS', async () => {
			await setupParChi('memory');
			const rows = await planRows(semiQ);
			expect(rows.some(r => JOIN_OPS.has(r.op)), `plan ops=${rows.map(r => r.op).join(',')}`).to.equal(false);
			const out = await results(semiQ + ' order by id');
			expect(out.map(r => r.id)).to.deep.equal([10, 20]);
		});

		it('child module reports every FK unverified: semi-join survives and EXISTS is answered from the data', async () => {
			await setupParChi('unverified');
			const rows = await planRows(semiQ);
			expect(rows.some(r => JOIN_OPS.has(r.op)), `plan ops=${rows.map(r => r.op).join(',')}`).to.equal(true);
			const out = await results(semiQ + ' order by id');
			expect(out.map(r => r.id)).to.deep.equal([10]);
		});
	});

	describe('lookupCoveringFK / seedTableForeignKeyInds', () => {
		it('parent side marks the FKs referencing it: both producers skip that FK and keep the sibling', async () => {
			await setupParChi('memory');
			parentRowsRemovedUnseen('par');
			const table = (name: string): TableSchema => db.schemaManager.findTable(name, 'main')!;
			const findParent = (t: string, s: string) => db.schemaManager.findTable(t, s);
			// Columns of chi: id(0), pa(1), sb(2).
			expect(lookupCoveringFK(table('chi'), table('par'), [1], [0]), 'marked FK').to.equal(undefined);
			expect(lookupCoveringFK(table('chi'), table('sib'), [2], [0]), 'sibling FK').to.exist;
			const inds = seedTableForeignKeyInds(table('chi'), findParent);
			expect(inds, 'only the sibling seeds').to.have.lengthOf(1);
			expect(inds[0].target).to.deep.include({ kind: 'table', table: 'sib' });
		});
	});

	describe('fan-out lookup join', () => {
		function fanOutBranchModes(rows: readonly PlanRow[]): string[] {
			const fo = rows.find(r => r.op === 'FANOUTLOOKUPJOIN' || r.node_type === 'FanOutLookupJoin');
			if (!fo || !fo.properties) return [];
			const props = JSON.parse(fo.properties) as { branches?: { mode: string }[] };
			return (props.branches ?? []).map(b => b.mode);
		}

		it('every FK unverified: FK-aligned inner branches still cluster — as cross, not vanishing wholesale', async () => {
			// The gated lookupCoveringFK fails the at-most-one existence proof, but
			// recognizeBranch falls through to the sound `cross` mode instead of
			// bailing the entire cluster. With the FKs verified the same branches
			// cluster as `atMostOne-inner` (parallel-fanout.spec.ts).
			//
			// Cross branches (unlike atMostOne ones) pass through crossGuardsPass,
			// which refuses to cluster on UNKNOWN row estimates — a never-analyzed
			// table must not authorize an unbounded Cartesian product. Run ANALYZE
			// so the guard sees measured (empty ⇒ 0-row) estimates and the cluster
			// this test exists to observe can actually form.
			db.registerModule('hi_lat_memory', new HighLatencyMemoryModule());
			// Mirror parallel-fanout.spec.ts: cap=2 so 3 branches yield a positive
			// latency win and the cost gate fires.
			const before = db.optimizer.tuning;
			db.optimizer.updateTuning({ ...before, parallel: { ...before.parallel, concurrency: 2 } });
			try {
				await db.exec('create table cust (id integer primary key, name text) using hi_lat_memory');
				await db.exec('create table prod (id integer primary key, sku text) using hi_lat_memory');
				await db.exec('create table region (id integer primary key, label text) using hi_lat_memory');
				await db.exec(`create table orders (
					order_id integer primary key,
					customer_id integer not null references cust(id),
					product_id integer not null references prod(id),
					region_id integer not null references region(id),
					total real
				) using unverified`);
				for (const t of ['orders', 'cust', 'prod', 'region']) {
					await db.exec(`analyze ${t}`);
				}
				const plan = await planRows(`select o.order_id, c.name, p.sku, r.label
					from orders o
					inner join cust c on o.customer_id = c.id
					inner join prod p on o.product_id = p.id
					inner join region r on o.region_id = r.id`);
				expect(fanOutBranchModes(plan), `ops=${plan.map(r => r.op).join(',')}`)
					.to.deep.equal(['cross', 'cross', 'cross']);
				expect(joinCount(plan), `ops=${plan.map(r => r.op).join(',')}`).to.equal(0);
			} finally {
				db.optimizer.updateTuning(before);
			}
		});
	});
});
