/**
 * The record of unverified constraints: a database opened again distrusts the foreign keys, CHECKs and
 * NOT NULLs that were distrusted when it was last used.
 * See docs/store-catalog-persistence.md § Unverified constraints.
 */

import { describe, it, beforeEach } from 'mocha';
import { expect } from 'chai';
import { Database, MemoryTableModule, asyncIterableToArray, type TableSchema } from '@quereus/quereus';
import { IsolationModule } from '@quereus/isolation';
import {
	CONSTRAINT_VERIFICATION_META_NAME,
	StoreModule,
	buildDataKey,
	buildMetaCatalogKey,
	bytesEqual,
	serializeRow,
	type KVStore,
	type KVStoreProvider,
	type RehydrationResult,
} from '../src/index.js';
import { createInMemoryProvider } from '../src/testing/index.js';
import { copyOf, gatedProvider, type Disk } from './gated-provider.js';

const ENTRY_KEY = buildMetaCatalogKey(CONSTRAINT_VERIFICATION_META_NAME);

/** A schema change that leaves constraints in doubt. */
interface DoubtfulChange {
	what: string;
	setup(db: Database): Promise<void>;
	change(db: Database): Promise<unknown>;
	/** Whether the catalog `db` has loaded shows the change. */
	applied(db: Database): boolean;
	/** For each constraint in doubt from then on, a query for its `verified`. */
	doubted: string[];
}

function tableOf(db: Database, name: string): TableSchema | undefined {
	return db.schemaManager.getTable('main', name);
}

/** `p.code` is read by a CHECK and a foreign key of `p` and referenced by one of `c`. */
async function createKeyedByCode(db: Database): Promise<void> {
	await db.exec(`
		create table g (id integer primary key, code text, unique (code)) using store;
		create table p (id integer primary key, code text references g(code), unique (code), check (code <> '')) using store;
		create table c (id integer primary key, pcode text references p(code)) using store;
		insert into g values (1, '1');
		insert into p values (1, '1');
		insert into c values (1, '1');
	`);
}

const KEYED_BY_CODE = [
	`select verified from check_constraint_info('p')`,
	`select verified from foreign_key_info('p')`,
	`select verified from foreign_key_info('c')`,
];

/** `t.n` is taken to hold a NULL and a value that breaks its CHECK. */
async function createDoubted(db: Database): Promise<void> {
	await db.exec('create table t (id integer primary key, n integer not null, constraint ck check (n > 0)) using store');
	db.schemaManager.setConstraintVerification('main', 't', { notNull: { n: false }, checks: { ck: false } });
	await db.exec('insert into t values (1, 1)');
}

const DOUBTFUL_CHANGES: DoubtfulChange[] = [
	{
		what: 'adding a foreign key with foreign_keys off',
		setup: db => db.exec(`
			create table p (id integer primary key) using store;
			create table c (id integer primary key, pid integer) using store;
			insert into c values (1, 99);
			pragma foreign_keys = false;
		`),
		change: db => db.exec('alter table c add constraint fk foreign key (pid) references p(id)'),
		applied: db => tableOf(db, 'c')?.foreignKeys?.length === 1,
		doubted: [`select verified from foreign_key_info('c')`],
	},
	{
		what: 'a failed apply putting back the CHECK it dropped',
		setup: db => db.exec(`
			create table t (id integer primary key, v integer, constraint ck check (v > 0)) using store;
			insert into t values (1, 5);
			declare schema main { table t { id integer primary key, v integer, constraint ck check (v > 10) } using store }
		`),
		change: db => db.exec('apply schema main').then(() => { throw new Error('the apply should fail'); }, () => undefined),
		applied: db => tableOf(db, 't')?.checkConstraints.length === 1,
		doubted: [`select verified from check_constraint_info('t')`],
	},
	{
		what: 'set data type',
		setup: createKeyedByCode,
		change: db => db.exec('alter table p alter column code set data type integer'),
		applied: db => tableOf(db, 'p')?.columns[1].logicalType.name === 'INTEGER',
		doubted: KEYED_BY_CODE,
	},
	{
		what: 'set collate',
		setup: createKeyedByCode,
		change: db => db.exec('alter table p alter column code set collate nocase'),
		applied: db => tableOf(db, 'p')?.columns[1].collation === 'NOCASE',
		doubted: KEYED_BY_CODE,
	},
	{
		what: 'renaming a column whose NOT NULL is unverified',
		setup: createDoubted,
		change: db => db.exec('alter table t rename column n to m'),
		applied: db => tableOf(db, 't')?.columnIndexMap.has('m') === true,
		doubted: [`select notnull_verified as verified from table_info('t') where name = 'm'`],
	},
	{
		what: 'renaming an unverified constraint',
		setup: createDoubted,
		change: db => db.exec('alter table t rename constraint ck to ck2'),
		applied: db => tableOf(db, 't')?.checkConstraints[0].name === 'ck2',
		doubted: [`select verified from check_constraint_info('t')`],
	},
	{
		what: 'renaming a table with unverified constraints',
		setup: createDoubted,
		change: db => db.exec('alter table t rename to u'),
		applied: db => tableOf(db, 'u') !== undefined,
		doubted: [
			`select verified from check_constraint_info('u')`,
			`select notnull_verified as verified from table_info('u') where name = 'n'`,
		],
	},
	{
		what: 'detaching a maintained table that holds a NULL its body does not rule out',
		setup: async db => {
			await db.exec('create table src (id integer primary key, v text not null) using store');
			db.schemaManager.setConstraintVerification('main', 'src', { notNull: { v: false } });
			await db.exec('create table mt (id integer primary key, v text not null) using store maintained as select id, v from src');
			await db.ingestExternalRowChanges([{ tableName: 'src', change: { op: 'insert', newRow: [1, null] } }]);
		},
		change: db => db.exec('alter table mt drop maintained'),
		applied: db => tableOf(db, 'mt')?.derivation === undefined,
		doubted: [
			`select notnull_verified as verified from table_info('mt') where name = 'v'`,
			// The row is found: a trusted NOT NULL would make this return nothing.
			`select 0 as verified from mt where v is null`,
		],
	},
];

/** A child `c` whose one row references the key 1 of `p`, and what a load makes of the two. */
interface LoadedReference {
	what: string;
	/** Creates and fills `p`. */
	parent: string;
	/** Creates and fills `c`; by default a stored table. */
	child?: string;
	/** On a provider without an atomic commit a session that was not closed leaves every view in doubt. */
	atomic: boolean;
	/** Changes the stored rows of `src` between the sessions. */
	damage?(src: KVStore): Promise<void>;
	/** Runs before the load. */
	before?: string;
	/** Runs after the load. */
	after?: string;
}

const EMPTY_PARENT = 'create table p (id integer primary key) using memory';
const STORED_CHILD = `
	create table c (id integer primary key, pid integer references p(id)) using store;
	insert into c values (1, 1);
`;

/** `p` as a view kept in memory over the stored `src`. */
function viewInMemory(rule = ''): string {
	return `
		create table src (k integer primary key, code integer not null unique) using store;
		insert into src values (1, 1);
		create table p (id integer not null primary key${rule}) using memory maintained as select code as id from src;
	`;
}

/** The load does not bring back the rows of `p` that `c` was checked against. */
const PARENT_LOST: LoadedReference[] = [
	{
		what: 'a memory table, created again in the store after the load',
		parent: `${EMPTY_PARENT}; insert into p values (1)`,
		atomic: true,
		after: 'create table p (id integer primary key) using store',
	},
	{
		what: 'a memory table, created again before the load',
		parent: `${EMPTY_PARENT}; insert into p values (1)`,
		atomic: true,
		before: EMPTY_PARENT,
	},
	{
		what: 'a view in memory whose rows break its CHECK, created again as a table',
		parent: viewInMemory(', constraint ck check (id < 5)'),
		atomic: true,
		damage: src => src.put(buildDataKey([2]), serializeRow([2, 9])),
		after: EMPTY_PARENT,
	},
	{
		what: 'a view in memory that cannot be filled and stays empty',
		parent: viewInMemory(),
		atomic: true,
		damage: src => src.put(buildDataKey([2]), serializeRow([2, 1])),
	},
	{
		what: 'a view in memory that was in doubt and has lost a row',
		parent: viewInMemory(),
		atomic: false,
		damage: src => src.delete(buildDataKey([1])),
	},
];

/** The load brings those rows back, or checks `c` against the ones there are. */
const PARENT_KNOWN: LoadedReference[] = [
	{ what: 'a stored table', parent: 'create table p (id integer primary key) using store; insert into p values (1)', atomic: true },
	{ what: 'a view in memory that is filled again', parent: viewInMemory(), atomic: true },
	{
		what: 'a memory table that the refill of the child, a stored view, was checked against',
		parent: `${EMPTY_PARENT}; insert into p values (1)`,
		child: `
			create table src (k integer primary key, code integer) using store;
			insert into src values (1, 1);
			create table c (id integer not null primary key, pid integer references p(id)) using store maintained as select k as id, code as pid from src;
		`,
		atomic: false,
		before: `${EMPTY_PARENT}; insert into p values (1)`,
	},
];

describe('unverified constraints across a reopen', () => {
	let provider: KVStoreProvider;

	beforeEach(() => { provider = createInMemoryProvider(); });

	/** A new database over what is stored, which runs `before` and then loads. The one before it is never closed, as after a crash. */
	async function open(wrapped = false, before = ''): Promise<{ db: Database; result: RehydrationResult }> {
		const db = new Database();
		const mod = new StoreModule(provider);
		db.registerModule('store', wrapped ? new IsolationModule({ underlying: mod, overlay: new MemoryTableModule() }) : mod);
		if (before) await db.exec(before);
		return { db, result: await mod.rehydrateCatalog(db) };
	}

	async function openCleanly(wrapped = false): Promise<Database> {
		const { db, result } = await open(wrapped);
		expect(result.errors).to.deep.equal([]);
		return db;
	}

	async function rows(db: Database, sql: string): Promise<unknown[]> {
		return asyncIterableToArray(db.eval(sql));
	}

	async function createParentAndChild(db: Database): Promise<void> {
		await db.exec('create table p (id integer primary key) using store');
		await db.exec('create table c (id integer primary key, pid integer not null references p(id)) using store');
		await db.exec('insert into p values (1)');
		await db.exec('insert into c values (1, 1)');
	}

	async function insertOrphan(db: Database): Promise<void> {
		await db.exec('pragma foreign_keys = false');
		try {
			await db.exec('insert into c values (2, 99)');
		} finally {
			await db.exec('pragma foreign_keys = true');
		}
	}

	async function expectOrphanFound(db: Database, child: string): Promise<void> {
		expect(await rows(db, `select id from ${child} where not exists (select 1 from p where p.id = ${child}.pid)`)).to.deep.equal([{ id: 2 }]);
		expect(await rows(db, `select verified from foreign_key_info('${child}')`)).to.deep.equal([{ verified: 0 }]);
	}

	/** Create `c` and its parent in one session and load them in the next. */
	async function reopenReference({ parent, child = STORED_CHILD, atomic, damage, before, after }: LoadedReference): Promise<Database> {
		provider = gatedProvider(new Map(), () => true, atomic);
		const first = await openCleanly();
		await first.exec(parent);
		await first.exec(child);
		expect(await rows(first, `select verified from foreign_key_info('c')`)).to.deep.equal([{ verified: 1 }]);
		await damage?.(await provider.getStore('main', 'src'));
		const { db } = await open(false, before);
		if (after) await db.exec(after);
		return db;
	}

	/** Have the catalog store refuse the record as long as `refuses` says so. */
	async function refuseRecord(refuses: () => boolean): Promise<void> {
		const catalog = await provider.getCatalogStore();
		const put = catalog.put.bind(catalog);
		catalog.put = async (key, value, options) => {
			if (bytesEqual(key, ENTRY_KEY) && refuses()) throw new Error('disk full');
			await put(key, value, options);
		};
	}

	for (const wrapped of [false, true]) {
		it(`an orphan stored with foreign_keys off is still found${wrapped ? ', behind the isolation wrapper' : ''}`, async () => {
			const db = await openCleanly(wrapped);
			await createParentAndChild(db);
			await insertOrphan(db);
			await expectOrphanFound(await openCleanly(wrapped), 'c');
		});
	}

	it('the doubt follows a renamed table', async () => {
		const db = await openCleanly();
		await createParentAndChild(db);
		await insertOrphan(db);
		await db.exec('alter table c rename to c2');
		await expectOrphanFound(await openCleanly(), 'c2');
	});

	it('a commit stores no unchecked row while the record cannot be saved', async () => {
		const db = await openCleanly();
		await createParentAndChild(db);
		let full = true;
		await refuseRecord(() => full);

		let error: unknown;
		await insertOrphan(db).catch(e => { error = e; });
		expect(error).to.be.instanceOf(Error).with.property('message').that.matches(/Could not save which constraints .*disk full/);
		expect(await rows(db, 'select id from c')).to.deep.equal([{ id: 1 }]);
		expect(await rows(await openCleanly(), 'select id from c')).to.deep.equal([{ id: 1 }]);

		full = false;
		await insertOrphan(db);
		await expectOrphanFound(await openCleanly(), 'c');
	});

	it('in a transaction the commit reports the record that cannot be saved, not the statement whose row is pending', async () => {
		const db = await openCleanly();
		await createParentAndChild(db);
		await refuseRecord(() => true);
		await db.exec('pragma foreign_keys = false');
		await db.exec('begin');
		await db.exec('insert into c values (2, 99)');

		let error: unknown;
		await db.exec('commit').catch(e => { error = e; });
		expect(error).to.be.instanceOf(Error).with.property('message').that.matches(/Could not save which constraints/);
		expect(await rows(await openCleanly(), 'select id from c')).to.deep.equal([{ id: 1 }]);
	});

	it('a commit makes up for one failed write of the record', async () => {
		const db = await openCleanly();
		await createParentAndChild(db);
		let refusals = 1;
		await refuseRecord(() => refusals-- > 0);
		await insertOrphan(db);
		await expectOrphanFound(await openCleanly(), 'c');
	});

	it('an unreadable record leaves every constraint unverified, and the tables load', async () => {
		await createParentAndChild(await openCleanly());
		await (await provider.getCatalogStore()).put(ENTRY_KEY, new TextEncoder().encode('{"tables":{"main.c":{"checks":"x"}}}'));
		const db = await openCleanly();
		expect(await rows(db, `select verified from foreign_key_info('c')`)).to.deep.equal([{ verified: 0 }]);
		expect(await rows(db, `select name, notnull_verified from table_info('c') order by name`))
			.to.deep.equal([{ name: 'id', notnull_verified: 0 }, { name: 'pid', notnull_verified: 0 }]);
	});

	for (const { what, setup, change, applied, doubted } of DOUBTFUL_CHANGES) {
		it(`${what}: no stop leaves the change without the doubt`, async () => {
			const disk: Disk = new Map();
			const stops: Disk[] = [];
			let recording = false;
			provider = gatedProvider(disk, async () => {
				if (recording) stops.push(await copyOf(disk));
				return true;
			}, true);
			const db = await openCleanly();
			await setup(db);
			recording = true;
			await change(db);
			stops.push(await copyOf(disk));

			// The apply starts from a verified CHECK of the same name, and drops it first.
			const outcomes: boolean[] = [];
			for (const [index, stop] of stops.entries()) {
				provider = gatedProvider(stop, () => true, true);
				const reopened = await openCleanly();
				outcomes.push(applied(reopened));
				if (!outcomes[index] || !outcomes.includes(false)) continue;
				for (const query of doubted) {
					expect(await rows(reopened, query), `stop ${index} of ${stops.length}: ${query}`).to.deep.equal([{ verified: 0 }]);
				}
			}
			expect(outcomes, 'stops on both sides of the change').to.include(false);
			expect(outcomes[outcomes.length - 1], 'the change is saved').to.equal(true);
		});
	}

	for (const reference of PARENT_LOST) {
		it(`a foreign key is unverified after a load without its parent: ${reference.what}`, async () => {
			const db = await reopenReference(reference);
			expect(await rows(db, `select verified from foreign_key_info('c')`)).to.deep.equal([{ verified: 0 }]);
			expect(await rows(db, 'select id from c where not exists (select 1 from p where p.id = c.pid)')).to.deep.equal([{ id: 1 }]);
			// A load that finds the new parent in the store cannot tell it from the old one.
			const { db: later } = await open();
			expect(await rows(later, `select verified from foreign_key_info('c')`)).to.deep.equal([{ verified: 0 }]);
		});
	}

	for (const reference of PARENT_KNOWN) {
		it(`a foreign key stays verified after a load with its parent: ${reference.what}`, async () => {
			const db = await reopenReference(reference);
			expect(await rows(db, `select verified from foreign_key_info('c')`)).to.deep.equal([{ verified: 1 }]);
		});
	}

	it('a view that the load fills keeps its join to a parent that did not come back', async () => {
		const first = await openCleanly();
		await first.exec(`
			${EMPTY_PARENT};
			insert into p values (1);
			create table c (id integer primary key, pid integer not null references p(id)) using store;
			insert into c values (1, 1);
			create materialized view v using store as select c.id from c join p on p.id = c.pid;
		`);
		const { db, result } = await open(false, EMPTY_PARENT);
		expect(result.errors).to.deep.equal([]);
		expect(await rows(db, 'select id from v')).to.deep.equal([]);
		await db.exec('insert into p values (1); insert into c values (2, 1)');
		expect(await rows(db, 'select id from v order by id')).to.deep.equal([{ id: 1 }, { id: 2 }]);
	});

	it('the CHECK of a view that could not be imported is trusted again once the view is refilled', async () => {
		const checkVerified = (db: Database): Promise<unknown[]> => rows(db, `select verified from check_constraint_info('mt')`);
		const first = await openCleanly();
		await first.exec('create table src (id integer primary key, v integer not null) using store');
		await first.exec('insert into src values (1, 1)');
		await first.exec(`create table mt (id integer not null primary key, v integer not null, constraint ck check (v > 0))
			using store maintained as select id, v from src`);
		await (await provider.getStore('main', 'src')).put(buildDataKey([2]), serializeRow([2, -5]));

		const { db: second, result } = await open();
		expect(result.errors.map(({ error }) => error.message)).to.have.lengthOf(1);
		expect(result.errors[0].error.message).to.match(/CHECK constraint failed: ck/);
		expect(await checkVerified(second)).to.deep.equal([{ verified: 0 }]);
		await second.exec('update src set v = 5 where id = 2');

		expect(await checkVerified(await openCleanly())).to.deep.equal([{ verified: 1 }]);
		// It was saved as well, not only set for that session.
		const saved = await (await provider.getCatalogStore()).get(ENTRY_KEY);
		expect(new TextDecoder().decode(saved)).to.equal('{"tables":{}}');
	});
});
