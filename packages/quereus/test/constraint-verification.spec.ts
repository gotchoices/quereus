/**
 * Constraint verification state — per-column NOT NULL (`ColumnSchema.notNullUnverified`),
 * per-CHECK and per-foreign-key (`unverified`) — and its mutators,
 * `SchemaManager.setConstraintVerification` and `_markConstraintsUnverified`: a constraint
 * whose stored rows are not known to satisfy it gives the planner nothing, a change drops every
 * plan that relied on the old answer, and derived tables follow their sources.
 * See docs/module-capabilities.md § Constraint verification state.
 */

import { expect } from 'chai';
import { Database, type Statement } from '../src/index.js';
import { MemoryTableModule } from '../src/vtab/memory/module.js';
import type { Database as DatabaseType } from '../src/core/database.js';
import type { TableSchema } from '../src/schema/table.js';
import type { SchemaChangeInfo } from '../src/vtab/module.js';
import type { ModuleCapabilities } from '../src/vtab/capabilities.js';
import type { SqlValue } from '../src/common/types.js';
import { StatusCode } from '../src/common/types.js';
import { QuereusError } from '../src/common/errors.js';

/**
 * Adds a NOT NULL column over existing rows without filling it, and says so: the returned
 * column is declared NOT NULL and marked unverified. Unlike `TotalMemoryModule`
 * (alter-add-column-delegate.spec.ts) it does not declare the module-wide
 * `permitsGrandfatheredNotNullViolators`, so every other column stays verified.
 */
class UnfilledAddColumnModule extends MemoryTableModule {
	override getCapabilities(): ModuleCapabilities {
		return { ...super.getCapabilities(), delegatesNotNullBackfill: true };
	}

	override async alterTable(db: DatabaseType, schemaName: string, tableName: string, change: SchemaChangeInfo): Promise<TableSchema> {
		if (change.type !== 'addColumn') return super.alterTable(db, schemaName, tableName, change);
		const relaxed = await super.alterTable(db, schemaName, tableName, {
			type: 'addColumn',
			columnDef: { ...change.columnDef, constraints: [{ type: 'null' }] },
		});
		const added = change.columnDef.name.toLowerCase();
		const columns = relaxed.columns.map(c => c.name.toLowerCase() === added ? { ...c, notNull: true, notNullUnverified: true } : c);
		return Object.freeze({ ...relaxed, columns: Object.freeze(columns) });
	}
}

type Announced = [boolean, boolean | undefined];
const verified: Announced = [false, undefined];
const unverified: Announced = [true, true];

describe('Constraint verification state', () => {
	let db: Database;

	beforeEach(async () => {
		db = new Database();
		await db.exec('create table t (id integer primary key, a text, b text unique)');
		await db.exec(`insert into t values (1, 'x', 'p'), (2, 'y', 'q')`);
	});

	afterEach(async () => {
		await db.close();
	});

	async function rows(sql: string): Promise<Record<string, SqlValue>[]> {
		const out: Record<string, SqlValue>[] = [];
		for await (const row of db.eval(sql)) out.push(row);
		return out;
	}

	/** `[nullable, declaredNotNull]` of each column `stmt` announces now. */
	function typesOf(stmt: Statement): Announced[] {
		return stmt.getColumnDefs().map(c => [c.type.nullable, c.type.declaredNotNull]);
	}

	async function announced(sql: string): Promise<Announced[]> {
		const stmt = db.prepare(sql);
		try {
			return typesOf(stmt);
		} finally {
			await stmt.finalize();
		}
	}

	function setNotNull(table: string, notNull: Record<string, boolean>): TableSchema {
		return db.schemaManager.setConstraintVerification('main', table, { notNull });
	}

	function expectMisuse(action: () => unknown): void {
		let error: unknown;
		try {
			action();
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(QuereusError);
		expect((error as QuereusError).code).to.equal(StatusCode.MISUSE);
	}

	/** Whether `stmt`'s current plan was folded to an empty relation. */
	function foldsToEmpty(stmt: Statement): boolean {
		return (stmt.getPlanShape().nodeTypes.EmptyRelation ?? 0) > 0;
	}

	function isStale(name: string): boolean | undefined {
		return db.schemaManager.getMaintainedTable('main', name)?.derivation.stale;
	}

	it('makes only the named column read as unverified', async () => {
		setNotNull('t', { a: false });
		expect(await announced('select a, b from t')).to.deep.equal([unverified, verified]);
	});

	it('re-plans a statement prepared before the change', async () => {
		const stmt = db.prepare('select a from t');
		try {
			expect(typesOf(stmt)).to.deep.equal([verified]);
			setNotNull('t', { a: false });
			expect(typesOf(stmt)).to.deep.equal([unverified]);
			setNotNull('t', { a: true });
			expect(typesOf(stmt)).to.deep.equal([verified]);
		} finally {
			await stmt.finalize();
		}
	});

	it('announces nothing for a no-op, and refuses a constraint the table does not declare', async () => {
		await db.exec('create table n (id integer primary key, c text null)');
		let modified = 0;
		const off = db.schemaManager.getChangeNotifier().addListener(e => {
			if (e.type === 'table_modified' && e.objectName === 't') modified++;
		});
		try {
			setNotNull('t', { a: false });
			setNotNull('t', { a: false });
		} finally {
			off();
		}
		expect(modified).to.equal(1);
		expectMisuse(() => setNotNull('n', { c: false }));
		expectMisuse(() => db.schemaManager.setConstraintVerification('main', 't', { checks: { no_such_check: false } }));
		expectMisuse(() => db.schemaManager.setConstraintVerification('main', 't', { foreignKeys: { no_such_fk: false } }));
	});

	it('an unverified foreign key stops the anti-join fold', async () => {
		await db.exec('create table p (id integer primary key)');
		await db.exec('create table c (id integer primary key, pid integer not null references p(id))');
		const fk = db.schemaManager.getTable('main', 'c')!.foreignKeys![0].name!;
		const stmt = db.prepare('select count(*) as n from c where not exists (select 1 from p where p.id = c.pid)');
		try {
			expect(foldsToEmpty(stmt)).to.equal(true);
			db.schemaManager.setConstraintVerification('main', 'c', { foreignKeys: { [fk]: false } });
			expect(foldsToEmpty(stmt)).to.equal(false);
			expect(await rows(`select distinct verified from foreign_key_info('c')`)).to.deep.equal([{ verified: 0 }]);
			db.schemaManager.setConstraintVerification('main', 'c', { foreignKeys: { [fk]: true } });
			expect(foldsToEmpty(stmt)).to.equal(true);
		} finally {
			await stmt.finalize();
		}
	});

	it('an unverified CHECK no longer folds a contradicting filter', async () => {
		await db.exec('create table k (id integer primary key, n integer check (n > 0))');
		const check = db.schemaManager.getTable('main', 'k')!.checkConstraints[0].name!;
		const stmt = db.prepare('select * from k where n <= 0');
		try {
			expect(foldsToEmpty(stmt)).to.equal(true);
			db.schemaManager.setConstraintVerification('main', 'k', { checks: { [check]: false } });
			expect(foldsToEmpty(stmt)).to.equal(false);
			expect(await rows(`select verified from check_constraint_info('k')`)).to.deep.equal([{ verified: 0 }]);
		} finally {
			await stmt.finalize();
		}
	});

	it('marks a stale or unnamed foreign key on the live record, and skips one that was dropped', async () => {
		await db.exec('create table p (id integer primary key)');
		await db.exec('create table c (id integer primary key, pid integer not null references p(id))');
		const stale = db.schemaManager.getTable('main', 'c')!.foreignKeys![0];
		await db.exec('alter table c set tags (note = 1)');
		const fkState = (): boolean | undefined => db.schemaManager.getTable('main', 'c')!.foreignKeys![0].unverified;
		db.schemaManager._markConstraintsUnverified('main', 'c', { foreignKeys: [{ ...stale, name: undefined }] });
		expect(fkState()).to.equal(true);
		db.schemaManager.setConstraintVerification('main', 'c', { foreignKeys: { [stale.name!]: true } });
		db.schemaManager._markConstraintsUnverified('main', 'c', { foreignKeys: [{ ...stale, name: 'dropped_fk' }] });
		expect(fkState()).to.equal(undefined);
	});

	it('a maintained table and a materialized view over it follow the source', async () => {
		await db.exec('create table mt (id integer primary key, a text) maintained as select id, a from t');
		await db.exec('create materialized view mv as select id, a from mt');
		// Prepared before the change, so each must re-plan to see it.
		const overMt = db.prepare('select id, a from mt');
		const overMv = db.prepare('select id, a from mv');
		try {
			expect([typesOf(overMt), typesOf(overMv)]).to.deep.equal([[verified, verified], [verified, verified]]);
			setNotNull('t', { a: false });
			expect([typesOf(overMt), typesOf(overMv)]).to.deep.equal([[verified, unverified], [verified, unverified]]);
			expect([isStale('mt'), isStale('mv')]).to.deep.equal([false, false]);
			setNotNull('t', { a: true });
			expect([typesOf(overMt), typesOf(overMv)]).to.deep.equal([[verified, verified], [verified, verified]]);
		} finally {
			await overMt.finalize();
			await overMv.finalize();
		}
	});

	it('a materialized view keyed on the column goes stale, still answers, and refresh revives it', async () => {
		await db.exec('create materialized view mk as select b, a from t');
		setNotNull('t', { b: false });
		expect(isStale('mk')).to.equal(true);
		expect(await rows('select b, a from mk order by b')).to.deep.equal([{ b: 'p', a: 'x' }, { b: 'q', a: 'y' }]);
		setNotNull('t', { b: true });
		await db.exec('refresh materialized view mk');
		expect(isStale('mk')).to.equal(false);
	});

	it('keeps a set state across later ALTERs the memory module answers from its own copy', async () => {
		await db.exec('create table p (id integer primary key)');
		await db.exec('create table c (id integer primary key, pid integer not null, n integer null, constraint fk_p foreign key (pid) references p(id))');
		db.schemaManager.setConstraintVerification('main', 'c', { notNull: { pid: false }, foreignKeys: { fk_p: false } });
		await db.exec('alter table c add column z integer null');
		await db.exec('alter table c rename constraint fk_p to fk_parent');
		await db.exec('alter table c rename column pid to parent_id');
		await db.exec('alter table c alter column n set not null');
		expect(await rows(`select name, verified from foreign_key_info('c')`)).to.deep.equal([{ name: 'fk_parent', verified: 0 }]);
		expect(await rows(`select name, notnull_verified from table_info('c') where name in ('parent_id', 'n') order by name`))
			.to.deep.equal([{ name: 'n', notnull_verified: 1 }, { name: 'parent_id', notnull_verified: 0 }]);
	});

	it('registers the state a module returns from alterTable', async () => {
		db.registerModule('unfilled', new UnfilledAddColumnModule());
		await db.exec('create table u (id integer primary key) using unfilled');
		await db.exec('insert into u values (1), (2)');
		await db.exec('alter table u add column w text not null');
		expect(await rows('select count(*) as n from u where w is null')).to.deep.equal([{ n: 2 }]);
		expect(await announced('select id, w from u')).to.deep.equal([verified, unverified]);
	});
});
