import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import { Database, MemoryTableModule, QuereusError, StatusCode, asyncIterableToArray } from '@quereus/quereus';
import type { SqlValue, UpdateArgs } from '@quereus/quereus';
import { IsolationModule } from '../src/index.js';

/**
 * A commit writes the columns its transaction changed, and leaves a column another connection
 * changed in the meantime alone (docs/design-isolation-layer.md § Isolation Level Provided).
 *
 * Two databases share one isolation module over one memory module, so each has its own staged
 * rows and both see the same committed ones.
 */
describe('commit writes only the columns its transaction changed', () => {
	let mine: Database;
	let theirs: Database;

	beforeEach(() => {
		const iso = new IsolationModule({ underlying: new MemoryTableModule() });
		mine = new Database();
		theirs = new Database();
		mine.registerModule('isolated', iso);
		theirs.registerModule('isolated', iso);
	});

	afterEach(async () => {
		await mine.close();
		await theirs.close();
	});

	/** Creates tables through `mine` and makes them known to `theirs`, which cannot create them again. */
	async function setup(...sql: string[]): Promise<void> {
		for (const statement of sql) await mine.exec(statement);
		for (const table of mine.schemaManager.getMainSchema().getAllTables()) {
			theirs.schemaManager.getMainSchema().addTable(table);
		}
	}

	async function rows(sql: string): Promise<SqlValue[][]> {
		return (await asyncIterableToArray(mine.eval(sql))).map(row => Object.values(row) as SqlValue[]);
	}

	/** Runs `transaction` on `mine`; '-- theirs: <sql>' entries run and commit on the other connection. */
	async function run(transaction: string[]): Promise<void> {
		await mine.exec('begin');
		for (const statement of transaction) {
			const foreign = /^-- theirs: (.*)$/s.exec(statement);
			await (foreign ? theirs.exec(foreign[1]) : mine.exec(statement));
		}
		await mine.exec('commit');
	}

	const theirTitle = `-- theirs: update tasks set title = 'final' where id = 1`;
	const theirNote = `-- theirs: update tasks set note = 'their note' where id = 1`;

	/** Each starts from the one row (1, 'draft', false, 'n') and ends with the rows listed. */
	const cases: { name: string; transaction: string[]; expected: SqlValue[][] }[] = [
		{
			name: 'a column the other connection changed stays',
			transaction: ['update tasks set done = true where id = 1', theirTitle],
			expected: [[1, 'final', true, 'n']],
		},
		{
			name: 'a column both changed takes the value of the last commit',
			transaction: [`update tasks set title = 'mine' where id = 1`, theirTitle],
			expected: [[1, 'mine', false, 'n']],
		},
		{
			name: 'two updates of one row write the columns of both',
			transaction: [`update tasks set title = 'mine' where id = 1`, 'update tasks set done = true where id = 1', theirNote],
			expected: [[1, 'mine', true, 'their note']],
		},
		{
			name: 'a rolled back savepoint takes its column off the list',
			transaction: [
				`update tasks set note = 'mine' where id = 1`,
				'savepoint s', `update tasks set title = 'mine' where id = 1`, 'rollback to s',
				'update tasks set done = true where id = 1', theirTitle,
			],
			expected: [[1, 'final', true, 'mine']],
		},
		{
			name: 'a value changed and changed back is still written',
			transaction: [
				'update tasks set done = true where id = 1', 'update tasks set done = false where id = 1',
				`-- theirs: update tasks set done = true, title = 'final' where id = 1`,
			],
			expected: [[1, 'final', false, 'n']],
		},
		{
			name: 'setting a column to its own value changes nothing',
			transaction: ['update tasks set title = title where id = 1', theirTitle],
			expected: [[1, 'final', false, 'n']],
		},
		{
			name: 'the update arm of an upsert writes its assignments',
			transaction: [`insert into tasks values (1, 'x', false, 'x') on conflict (id) do update set done = true`, theirTitle],
			expected: [[1, 'final', true, 'n']],
		},
		{
			name: 'insert or replace writes the whole row, also over an update of the same row',
			transaction: [
				'update tasks set done = true where id = 1',
				`insert or replace into tasks values (1, 'new', false, 'new')`, theirTitle,
			],
			expected: [[1, 'new', false, 'new']],
		},
		{
			name: 'delete and insert of one key writes the whole row, also when updated afterwards',
			transaction: [
				'delete from tasks where id = 1', `insert into tasks values (1, 'new', false, 'new')`,
				'update tasks set done = true where id = 1', theirTitle,
			],
			expected: [[1, 'new', true, 'new']],
		},
		{
			name: 'a row moved to another key is written whole',
			transaction: ['update tasks set done = true where id = 1', 'update tasks set id = 2 where id = 1', theirTitle],
			expected: [[2, 'draft', true, 'n']],
		},
		{
			name: 'a row the other connection deleted stays deleted',
			transaction: ['update tasks set done = true where id = 1', '-- theirs: delete from tasks where id = 1'],
			expected: [],
		},
		{
			name: 'add column between the update and the commit',
			transaction: ['update tasks set done = true where id = 1', theirTitle, 'alter table tasks add column rank integer default 7'],
			expected: [[1, 'final', true, 'n', 7]],
		},
		{
			name: 'a column added with a value computed from the row keeps the value the transaction saw',
			transaction: [
				`update tasks set title = 'mine' where id = 1`, theirNote,
				`alter table tasks add column tag text default (new.title || '!')`,
			],
			expected: [[1, 'mine', false, 'their note', 'mine!']],
		},
		{
			name: 'drop column moves positions, also in the rows of an earlier savepoint',
			transaction: [
				'update tasks set done = true where id = 1', theirNote,
				'savepoint s', 'update tasks set done = false where id = 1',
				'alter table tasks drop column title', 'rollback to s',
			],
			expected: [[1, true, 'their note']],
		},
		{
			name: 'dropping the changed column leaves nothing of that change to write',
			transaction: [`update tasks set title = 'mine' where id = 1`, theirNote, 'alter table tasks drop column title'],
			expected: [[1, false, 'their note']],
		},
		{
			name: 'rename column keeps the change, also when another column takes the old name',
			transaction: [
				`update tasks set title = 'mine' where id = 1`, theirNote,
				'alter table tasks rename column title to heading', 'alter table tasks rename column note to title',
			],
			expected: [[1, 'mine', false, 'their note']],
		},
	];

	for (const { name, transaction, expected } of cases) {
		it(name, async () => {
			await setup(
				'create table tasks (id integer primary key, title text, done boolean, note text) using isolated',
				`insert into tasks values (1, 'draft', false, 'n')`);
			await run(transaction);
			expect(await rows('select * from tasks')).to.deep.equal(expected);
		});
	}

	it('a key change that cascades writes only the foreign key of the child', async () => {
		await setup(
			'create table parent (id integer primary key, name text) using isolated',
			'create table child (id integer primary key, pid integer references parent (id) on update cascade, note text) using isolated',
			`insert into parent values (1, 'p')`, `insert into child values (10, 1, 'n')`);
		await run(['update parent set id = 2 where id = 1', `-- theirs: update child set note = 'their note' where id = 10`]);
		expect(await rows('select * from child')).to.deep.equal([[10, 2, 'their note']]);
	});

	/** The commit of `transaction` must fail as a constraint error that names the other connection. */
	async function expectCommitRefused(transaction: string[]): Promise<void> {
		let error: unknown;
		try { await run(transaction); } catch (e) { error = e; }
		expect(error).to.be.instanceOf(QuereusError);
		expect((error as QuereusError).code).to.equal(StatusCode.CONSTRAINT);
		expect((error as QuereusError).message).to.match(/UNIQUE constraint failed.*Another connection changed the row/s);
	}

	it('fails the commit when the two changes together break a two-column unique key', async () => {
		await setup(
			'create table t (id integer primary key, a integer, b integer, unique (a, b)) using isolated',
			'insert into t values (1, 1, 1), (2, 2, 2), (3, 0, 0)');
		await expectCommitRefused([
			'update t set a = 9 where id = 3',   // valid by itself, must not be stored either
			'update t set a = 2 where id = 1', '-- theirs: update t set b = 2 where id = 1',
		]);
		expect(await rows('select * from t order by id')).to.deep.equal([[1, 1, 2], [2, 2, 2], [3, 0, 0]]);
	});

	it('fails the commit when the other change moves the row into a partial unique index', async () => {
		await setup(
			'create table t (id integer primary key, u integer, active integer) using isolated',
			'create unique index t_u on t (u) where active = 1',
			'insert into t values (1, 1, 0), (2, 2, 1)');
		await expectCommitRefused(['update t set u = 2 where id = 1', '-- theirs: update t set active = 1 where id = 1']);
		expect(await rows('select * from t order by id')).to.deep.equal([[1, 1, 1], [2, 2, 1]]);
	});
});

describe('UpdateArgs.changedColumns', () => {
	type MemoryTable = Awaited<ReturnType<MemoryTableModule['create']>>;

	/** Records the operation and the list of every write its tables receive. */
	class RecordingMemoryModule extends MemoryTableModule {
		readonly writes: [UpdateArgs['operation'], UpdateArgs['changedColumns']][] = [];

		private wrap(table: MemoryTable): MemoryTable {
			const { writes } = this;
			return new Proxy(table, {
				get(target, prop) {
					if (prop === 'update') {
						return (args: UpdateArgs) => {
							writes.push([args.operation, args.changedColumns]);
							return target.update(args);
						};
					}
					const value = Reflect.get(target, prop, target);
					return typeof value === 'function' ? value.bind(target) : value;
				},
			});
		}

		override async create(...args: Parameters<MemoryTableModule['create']>): Promise<MemoryTable> {
			return this.wrap(await super.create(...args));
		}

		override async connect(...args: Parameters<MemoryTableModule['connect']>): Promise<MemoryTable> {
			return this.wrap(await super.connect(...args));
		}
	}

	for (const isolated of [false, true]) {
		it(`names the columns an update changed ${isolated ? 'at commit, behind the isolation layer' : 'with each statement, without the isolation layer'}`, async () => {
			const recorder = new RecordingMemoryModule();
			const db = new Database();
			try {
				db.registerModule('m', isolated ? new IsolationModule({ underlying: recorder }) : recorder);
				await db.exec('create table t (id integer primary key, a integer, twice integer generated always as (a * 2) stored, b integer) using m');
				await db.exec('insert into t (id, a, b) values (1, 1, 1)');
				recorder.writes.length = 0;
				await db.exec('update t set a = 5, b = b where id = 1');
				await db.exec('update t set b = b where id = 1');
				await db.exec('insert into t (id, a, b) values (1, 0, 0) on conflict (id) do update set b = 2');
				await db.exec('delete from t where id = 1');

				const updates = recorder.writes.filter(([operation]) => operation === 'update');
				expect(updates).to.deep.equal([['update', ['a', 'twice']], ['update', []], ['update', ['b']]]);
				const others = recorder.writes.filter(([operation]) => operation !== 'update');
				expect(others.map(([, changed]) => changed)).to.satisfy((lists: unknown[]) => lists.every(list => list === undefined));
			} finally {
				await db.close();
			}
		});
	}
});
