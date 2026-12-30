/**
 * A change that is committed on a device reaches the other devices, whatever moment the
 * app stops at (docs/sync-transactions.md § Pending captures). A device here outlives its
 * runs: `start` opens a database and a sync manager over the data an earlier run left.
 */

import { expect } from 'chai';
import { Database, type QuereusError, type VirtualTableConnection } from '@quereus/quereus';
import { InMemoryKVStore, StoreEventEmitter, StoreModule, type KVStoreProvider, type WriteBatch } from '@quereus/store';
import { createSyncModule } from '../../src/create-sync-module.js';
import { generateSiteId } from '../../src/clock/site.js';
import { buildAllPendingCapturesScanBounds } from '../../src/metadata/keys.js';
import { PendingCaptureStore, type PendingCapture } from '../../src/metadata/pending-capture.js';
import { replyWatermark, type ChangeSet } from '../../src/sync/protocol.js';
import { createStoreAdapter } from '../../src/sync/store-adapter.js';
import type { SyncManagerImpl } from '../../src/sync/sync-manager-impl.js';
import { collect, createInMemoryProvider, makePeer, relayAll, settle, type Peer } from './_peer-harness.js';

/** A metadata store that can stop taking batches, as one whose process has stopped does. */
class MetadataStore extends InMemoryKVStore {
	stopped = false;
	/** Notes written over the store's life. */
	notesWritten = 0;

	override batch(): WriteBatch {
		const batch = super.batch();
		const write = batch.write.bind(batch);
		batch.write = () => this.stopped ? new Promise<void>(() => {}) : write();
		return batch;
	}

	override async put(...args: Parameters<InMemoryKVStore['put']>): Promise<void> {
		if (new TextDecoder().decode(args[0]).startsWith('pc:')) this.notesWritten++;
		await super.put(...args);
	}

	async notesLeft(): Promise<number> {
		let count = 0;
		for await (const _entry of this.iterate(buildAllPendingCapturesScanBounds())) count++;
		return count;
	}
}

/** Stripped from the engine's published declarations. */
interface ConnectionRegistry {
	getAllConnections(): VirtualTableConnection[];
}

interface Device {
	readonly metadata: MetadataStore;
	readonly data: KVStoreProvider;
	/** Storage behind a second store module, registered as `other`. */
	readonly otherData?: KVStoreProvider;
}

interface Run {
	readonly db: Database;
	readonly manager: SyncManagerImpl;
}

function newDevice(): Device {
	return {
		metadata: new MetadataStore(),
		data: createInMemoryProvider().provider,
	};
}

async function start({ metadata, data, otherData }: Device): Promise<Run> {
	const db = new Database();
	const events = new StoreEventEmitter();
	const storeModule = new StoreModule(data, events);
	db.registerModule('store', storeModule);
	await storeModule.rehydrateCatalog(db);
	if (otherData) {
		const otherModule = new StoreModule(otherData, new StoreEventEmitter());
		db.registerModule('other', otherModule);
		await otherModule.rehydrateCatalog(db);
	}
	const { syncManager } = await createSyncModule(metadata, {
		transactionSource: db,
		applyToStore: createStoreAdapter({ db, storeModule, events }),
		getTableSchema: (schema, table) => db.schemaManager.getTable(schema, table),
		keyNormalizerResolver: db.getKeyNormalizerResolver(),
	});
	return { db, manager: syncManager as SyncManagerImpl };
}

const READER = generateSiteId();

/** What `sets` tell another device, one line for each fact. */
function facts(sets: ChangeSet[]): string[] {
	return sets.flatMap(set => [
		...set.schemaMigrations.map(m => m.type === 'rename_table' ? `${m.type} ${m.fromTable} to ${m.table}` : `${m.type} ${m.table}`),
		...set.changes.map(c => c.type === 'delete'
			? `delete ${c.table} ${c.pk.join()}`
			: `${c.table} ${c.pk.join()} ${c.column} = ${String(c.value)}`),
	]);
}

describe('a commit the app stops right after', () => {
	const runs: Run[] = [];
	let device: Device;

	async function open(): Promise<Run> {
		const run = await start(device);
		runs.push(run);
		return run;
	}

	/** Run `setup` to the end, on a device whose `tasks` table holds one row, and return where a reader then stands. */
	async function prepare(setup = ''): Promise<ReturnType<typeof replyWatermark>> {
		const { db, manager } = await open();
		await db.exec(`create table tasks (id integer primary key, title text) using store; insert into tasks values (1, 'old'); ${setup}`);
		await manager.whenCommitsSettled();
		const read = replyWatermark(await manager.getChangesSince(READER));
		await db.close();
		return read;
	}

	/** Commit `sql` in a run that stops before any of it is recorded. */
	async function interrupted(sql: string): Promise<void> {
		const { db } = await open();
		device.metadata.stopped = true;
		await db.exec(sql);
		await settle();
		await db.close();
		device.metadata.stopped = false;
	}

	beforeEach(() => {
		device = newDevice();
	});

	afterEach(async () => {
		await Promise.all(runs.splice(0).map(run => run.db.close()));
	});

	const cases: Array<{ kind: string; setup?: string; sql: string; expected: string[] }> = [
		{
			kind: 'an update',
			sql: `update tasks set title = 'new' where id = 1`,
			expected: ['tasks 1 title = new'],
		},
		{
			kind: 'an insert',
			sql: `insert into tasks values (2, 'two')`,
			expected: ['tasks 2 id = 2', 'tasks 2 title = two'],
		},
		{
			kind: 'a delete',
			sql: 'delete from tasks where id = 1',
			expected: ['delete tasks 1'],
		},
		{
			kind: 'a new table with rows',
			sql: `begin; create table notes (id integer primary key) using store; insert into notes values (7); commit`,
			expected: ['create_table notes', 'notes 7 id = 7'],
		},
		{
			kind: 'an update and a later rename of its table',
			sql: `update tasks set title = 'new' where id = 1; alter table tasks rename to jobs`,
			expected: ['rename_table tasks to jobs', 'jobs 1 title = new'],
		},
		{
			kind: 'an update of a row older than one of its columns',
			setup: 'alter table tasks add column priority integer default 5',
			sql: `update tasks set title = 'new' where id = 1`,
			expected: ['tasks 1 title = new'],
		},
		{
			kind: 'a table dropped and created again',
			sql: `drop table tasks; create table tasks (id integer primary key, title text) using store; insert into tasks values (1, 'again')`,
			expected: ['drop_table tasks', 'create_table tasks', 'tasks 1 id = 1', 'tasks 1 title = again'],
		},
		{
			kind: 'a table created, filled and dropped',
			sql: `create table notes (id integer primary key) using store; insert into notes values (7); drop table notes`,
			expected: [],
		},
	];
	for (const { kind, setup, sql, expected } of cases) {
		it(`is recorded at the next start: ${kind}`, async () => {
			const read = await prepare(setup);
			await interrupted(sql);

			const { manager } = await open();
			expect(facts(await manager.getChangesSince(READER, read))).to.deep.equal(expected);
			expect(await device.metadata.notesLeft()).to.equal(0);
		});
	}

	it('is recorded as a delete when the row predates sync and was edited before its table was renamed', async () => {
		const db = new Database();
		db.registerModule('store', new StoreModule(device.data, new StoreEventEmitter()));
		await db.exec(`create table tasks (id integer primary key, title text) using store; insert into tasks values (1, 'old')`);
		await db.close();
		await interrupted(`begin; update tasks set title = 'new' where id = 1; alter table tasks rename to jobs; delete from jobs where id = 1; commit`);

		const { manager } = await open();
		expect(facts(await manager.getChangesSince(READER))).to.include('delete jobs 1');
	});

	it('is recorded when the database closes with the recording still queued', async () => {
		const read = await prepare();
		const { db, manager } = await open();
		let release!: () => void;
		void manager.onCommitChain(() => new Promise<void>(resolve => { release = resolve; }));
		await db.exec(`update tasks set title = 'new' where id = 1`);
		await db.close();
		release();
		await manager.whenCommitsSettled();

		const next = await open();
		expect(facts(await next.manager.getChangesSince(READER, read))).to.deep.equal(['tasks 1 title = new']);
		expect(await device.metadata.notesLeft()).to.equal(0);
	});

	it('leaves no note of rows whose table was dropped before they could be recorded', async () => {
		const read = await prepare();
		const { db, manager } = await open();
		let release!: () => void;
		void manager.onCommitChain(() => new Promise<void>(resolve => { release = resolve; }));
		await db.exec(`insert into tasks values (2, 'two')`);
		await db.exec('drop table tasks');
		release();
		await manager.whenCommitsSettled();
		expect(await device.metadata.notesLeft(), 'the rows found no table, so their note stays').to.equal(1);
		await db.close();

		const next = await open();
		expect(facts(await next.manager.getChangesSince(READER, read))).to.deep.equal(['drop_table tasks']);
		expect(await device.metadata.notesLeft()).to.equal(0);
	});

	it('is recorded for the module that committed, when the commit then failed in another', async () => {
		device = { ...device, otherData: createInMemoryProvider().provider };
		const read = await prepare(`create table others (id integer primary key, title text) using other; insert into others values (1, 'old')`);
		const { db } = await open();
		await db.exec('begin');
		await db.exec(`update tasks set title = 'new' where id = 1`);
		await db.exec(`update others set title = 'new' where id = 1`);
		const connection = (db as unknown as ConnectionRegistry).getAllConnections().at(-1)!;
		const commit = connection.commit;
		connection.commit = () => { throw new Error('storage failed'); };
		let failure: unknown;
		await db.exec('commit').catch(error => { failure = error; });
		connection.commit = commit;
		expect((failure as QuereusError)?.message).to.contain('storage failed');
		// The next commit must not write over the failed one's note.
		await db.exec(`insert into tasks values (2, 'two')`);
		await db.close();

		const next = await open();
		expect(await collect(next.db, 'select title from others')).to.deep.equal([{ title: 'old' }]);
		expect(facts(await next.manager.getChangesSince(READER, read))).to.have.members(
			['tasks 2 id = 2', 'tasks 2 title = two', 'tasks 1 title = new']);
		expect(await device.metadata.notesLeft()).to.equal(0);
	});

	it('records nothing for a transaction that was noted and never landed', async () => {
		const read = await prepare();
		const { db } = await open();
		db.onBeforeTransactionCommit(() => { throw new Error('stopped'); });
		await db.exec(`begin; update tasks set title = 'new' where id = 1; insert into tasks values (2, 'two')`);
		await db.exec('commit').catch(() => {});
		await db.close();
		expect(await device.metadata.notesLeft()).to.equal(1);

		const { manager } = await open();
		expect(facts(await manager.getChangesSince(READER, read))).to.deep.equal([]);
		expect(await device.metadata.notesLeft()).to.equal(0);
	});

	it('leaves a table alone whose primary key changed, and says so', async () => {
		const read = await prepare(`create table notes (id integer primary key, code text not null) using store; insert into notes values (1, 'a')`);
		await interrupted(`alter table notes alter primary key (code); insert into notes values (2, 'b'); update tasks set title = 'new' where id = 1`);

		const errors: string[] = [];
		const consoleError = console.error;
		console.error = (message: unknown) => { errors.push(String(message)); };
		try {
			const { manager } = await open();
			expect(facts(await manager.getChangesSince(READER, read))).to.deep.equal(['tasks 1 title = new']);
		} finally {
			console.error = consoleError;
		}
		expect(errors).to.have.lengthOf(1);
		expect(errors[0]).to.contain('main.notes: its primary key changed');
		expect(await device.metadata.notesLeft()).to.equal(0);
	});

	it('leaves no note of an ordinary commit or a rollback', async () => {
		await prepare();
		const { db, manager } = await open();
		const before = device.metadata.notesWritten;
		await db.exec(`begin; update tasks set title = 'gone' where id = 1; rollback`);
		expect(device.metadata.notesWritten - before, 'a rollback writes none').to.equal(0);
		await db.exec(`update tasks set title = 'new' where id = 1`);
		expect(device.metadata.notesWritten - before, 'a commit writes one').to.equal(1);
		await manager.whenCommitsSettled();
		expect(await device.metadata.notesLeft()).to.equal(0);
	});

	it('writes no note for memory tables, derived rows, or rows from sync', async () => {
		const sender: Peer = await makePeer('sender', { createOrders: true });
		runs.push(sender);
		await sender.db.exec(`insert into orders values (1, 'from the sender')`);
		await prepare(`
			create table orders (id integer primary key, note text) using store;
			create materialized view titles using store as select id, title from tasks`);
		const { db, manager } = await open();
		const before = device.metadata.notesWritten;

		await db.exec(`create table scratch (id integer primary key) using memory; insert into scratch values (1)`);
		await relayAll(sender, { ...sender, manager, db });
		expect(await collect(db, 'select note from orders')).to.deep.equal([{ note: 'from the sender' }]);
		expect(device.metadata.notesWritten - before).to.equal(0);

		device.metadata.stopped = true;
		await db.exec(`update tasks set title = 'new' where id = 1`);
		const [note] = await new PendingCaptureStore(device.metadata).load();
		expect(note.capture.tables.map(({ table }) => table), 'and not titles, which the update also wrote').to.deep.equal(['tasks']);
	});
});

describe('PendingCaptureStore', () => {
	it('splits a large note and reads it back whole', async () => {
		const kv = new MetadataStore();
		const store = new PendingCaptureStore(kv);
		const long = 'x'.repeat(100_000);
		const capture: PendingCapture = {
			schemaEvents: [{ type: 'create', objectType: 'table', moduleName: 'store', schemaName: 'main', objectName: 'a', ddl: 'create …', remote: false }],
			tables: [
				{ schema: 'main', table: 'a', keyColumns: ['k'], written: Array.from({ length: 25 }, (_, i) => [`${i}${long}`]), deleted: [[new Uint8Array([1, 2])], [9007199254740993n]] },
				{ schema: 'main', table: 'b', generation: 'g', keyColumns: ['k'], written: [[1]], deleted: [] },
			],
		};
		const written = await store.write(capture);
		expect(await kv.notesLeft()).to.equal(3);

		const [note, ...rest] = await new PendingCaptureStore(kv).load();
		expect(rest).to.deep.equal([]);
		expect(note.sequence).to.equal(written.sequence);
		expect(note.capture.schemaEvents).to.deep.equal(capture.schemaEvents);
		const rowsOf = (table: string, kind: 'written' | 'deleted') =>
			note.capture.tables.filter(noted => noted.table === table).flatMap(noted => noted[kind]);
		expect(rowsOf('a', 'written')).to.deep.equal(capture.tables[0].written);
		expect(rowsOf('a', 'deleted')).to.deep.equal(capture.tables[0].deleted);
		expect(rowsOf('b', 'written')).to.deep.equal([[1]]);

		await store.discard(note);
		expect(await kv.notesLeft()).to.equal(0);
	});
});
