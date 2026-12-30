/**
 * `Database.registerModule` over a name in use: what happens to the event emitter and the
 * registered connections of the instance before. That tables, plans and materialized views
 * follow the new instance needs a module whose data outlives it, so it is tested in
 * `quereus-store/test/module-replacement.spec.ts`.
 */
import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import type { VirtualTableConnection } from '../../src/vtab/connection.js';
import { DefaultVTableEventEmitter } from '../../src/vtab/events.js';
import { MemoryTableModule } from '../../src/vtab/memory/module.js';

class RecordingConnection implements VirtualTableConnection {
	readonly connectionId: string;
	readonly calls: string[] = [];

	constructor(readonly tableName: string) {
		this.connectionId = `recording-${tableName}`;
	}

	begin(): void { this.calls.push('begin'); }
	commit(): void { this.calls.push('commit'); }
	rollback(): void { this.calls.push('rollback'); }
	createSavepoint(): void { /* not asserted */ }
	releaseSavepoint(): void { /* not asserted */ }
	rollbackToSavepoint(): void { /* not asserted */ }
	disconnect(): void { /* no-op */ }
}

describe('Replacing a registered module', () => {
	let db: Database;

	beforeEach(() => { db = new Database(); });
	afterEach(async () => { await db.close(); });

	it('hears a shared emitter once, and a new one in place of the old', () => {
		const shared = new DefaultVTableEventEmitter();
		const own = new DefaultVTableEventEmitter();
		const heard: string[] = [];
		db.onDataChange(event => heard.push(event.tableName));
		const emit = (emitter: DefaultVTableEventEmitter, tableName: string): void =>
			emitter.emitDataChange({ type: 'insert', schemaName: 'main', tableName, key: [1], newRow: [1] });

		db.registerModule('m', new MemoryTableModule(shared));
		db.registerModule('M', new MemoryTableModule(shared));
		emit(shared, 'shared');
		db.registerModule('m', new MemoryTableModule(own));
		emit(own, 'own');
		emit(shared, 'no longer hooked');

		expect(heard).to.deep.equal(['shared', 'own']);
	});

	it('rolls back the connections of the replaced instance when the transaction commits', async () => {
		db.registerModule('m', new MemoryTableModule());
		await db.exec('create table t (id integer primary key) using m');
		await db.exec('create table x (id integer primary key) using m');
		await db.exec('create table temp.x (id integer primary key)');

		const qualified = new RecordingConnection('main.t');
		const bare = new RecordingConnection('t');
		const ambiguous = new RecordingConnection('x');
		await db.exec('begin');
		for (const connection of [qualified, bare, ambiguous]) await db.registerConnection(connection);
		db.registerModule('m', new MemoryTableModule());
		await db.exec('commit');

		expect(qualified.calls).to.deep.equal(['begin', 'rollback']);
		expect(bare.calls).to.deep.equal(['begin', 'rollback']);
		expect(ambiguous.calls, 'may belong to temp.x').to.deep.equal(['begin', 'commit']);
	});
});
