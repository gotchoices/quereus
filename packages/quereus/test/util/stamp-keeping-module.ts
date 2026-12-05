import { DefaultVTableEventEmitter, MemoryTableModule } from '../../src/index.js';
import type { Database } from '../../src/core/database.js';
import type { Row } from '../../src/common/types.js';
import type { TableSchema } from '../../src/schema/table.js';
import type { MemoryTable } from '../../src/vtab/memory/table.js';
import type { BackingHost } from '../../src/vtab/backing-host.js';
import type { VirtualTableConnection } from '../../src/vtab/connection.js';
import type { VTableDataChangeEvent } from '../../src/vtab/events.js';

/** What one connection has staged, and what it had staged when each savepoint was taken. */
interface ConnectionStamps {
	staged?: { key: string; stamp: string | undefined };
	snapshots: Map<number, ConnectionStamps['staged']>;
}

/**
 * What a durable module would keep across a reopen: each table's committed rows and the committed
 * derivation stamps, keyed by lowercased `schema.table`. Hand the same disk to the module of a
 * second Database to simulate opening the same storage again.
 */
export class StampDisk {
	readonly rows = new Map<string, Row[]>();
	readonly stamps = new Map<string, string>();
}

/** A data-change emitter that also reports each committed write, which the memory module emits
 *  from inside the table's commit. */
class CommitWatchingEmitter extends DefaultVTableEventEmitter {
	onCommittedWrite?: () => void;

	override emitDataChange(event: VTableDataChangeEvent): void {
		super.emitDataChange(event);
		this.onCommittedWrite?.();
	}
}

/**
 * A memory module whose backing host keeps derivation stamps the way the `BackingHost`
 * contract describes: a stamp staged on a connection commits with that connection's
 * `commit()`, and is discarded by its `rollback()` or by a rollback to a savepoint taken
 * before the stage. Committed stamps live in {@link committedStamps} (the disk's), keyed by
 * lowercased `schema.table`.
 *
 * Host obligations 1 and 3, the simple way: every commit that writes a table of this module, and
 * every `replaceContents`, voids the stamp of every stored backing whose maintenance is not live.
 *
 * Reopen: a table created while {@link disk} holds rows for it starts with those rows (seeded
 * through the memory host directly, which voids nothing); {@link snapshot} copies the committed
 * rows of every table onto the disk.
 *
 * The backing connection the engine uses may be one a `select` registered, never handed out
 * by this host's `connect()`, so the transaction methods of a connection are wrapped the first
 * time a stamp is staged on it. A savepoint taken before that has no snapshot here, which is
 * exactly "taken before the stage".
 */
export class StampKeepingMemoryModule extends MemoryTableModule {
	private readonly connections = new Map<VirtualTableConnection, ConnectionStamps>();
	private db?: Database;

	constructor(readonly disk = new StampDisk()) {
		const emitter = new CommitWatchingEmitter();
		super(emitter);
		emitter.onCommittedWrite = () => this.voidStampsOfNonLiveTables();
	}

	get committedStamps(): Map<string, string> {
		return this.disk.stamps;
	}

	override async create(db: Database, tableSchema: TableSchema): Promise<MemoryTable> {
		this.db = db;
		const table = await super.create(db, tableSchema);
		const stored = this.disk.rows.get(qualifiedKey(tableSchema.schemaName, tableSchema.name));
		if (stored) await super.getBackingHost(db, tableSchema.schemaName, tableSchema.name)!.replaceContents(stored);
		return table;
	}

	/** Copies every table's committed rows onto the disk. */
	async snapshot(db: Database): Promise<void> {
		for (const key of this.tables.keys()) {
			const dot = key.indexOf('.');
			const host = super.getBackingHost(db, key.slice(0, dot), key.slice(dot + 1))!;
			const conn = host.connect();
			const rows: Row[] = [];
			for await (const row of host.scanEffective(conn, {})) rows.push(row);
			await conn.disconnect();
			this.disk.rows.set(key, rows);
		}
	}

	override getBackingHost(db: Database, schemaName: string, tableName: string): BackingHost | undefined {
		const inner = super.getBackingHost(db, schemaName, tableName);
		if (!inner) return undefined;
		const key = qualifiedKey(schemaName, tableName);
		return {
			ownsConnection: conn => inner.ownsConnection(conn),
			connect: () => inner.connect(),
			applyMaintenance: (conn, ops) => inner.applyMaintenance(conn, ops),
			replaceContents: async (rows, onDuplicateKey) => {
				await inner.replaceContents(rows, onDuplicateKey);
				this.committedStamps.delete(key);
				this.voidStampsOfNonLiveTables();
			},
			scanEffective: (conn, req) => inner.scanEffective(conn, req),
			readDerivationStamp: async () => this.committedStamps.get(key),
			stageDerivationStamp: (conn, stamp) => { this.track(conn).staged = { key, stamp }; },
		};
	}

	private voidStampsOfNonLiveTables(): void {
		for (const key of [...this.committedStamps.keys()]) {
			const dot = key.indexOf('.');
			if (!this.db?.isMaintenanceLive(key.slice(0, dot), key.slice(dot + 1))) this.committedStamps.delete(key);
		}
	}

	private track(conn: VirtualTableConnection): ConnectionStamps {
		const existing = this.connections.get(conn);
		if (existing) return existing;
		const state: ConnectionStamps = { snapshots: new Map() };
		this.connections.set(conn, state);
		const commit = conn.commit.bind(conn);
		const rollback = conn.rollback.bind(conn);
		const createSavepoint = conn.createSavepoint.bind(conn);
		const releaseSavepoint = conn.releaseSavepoint.bind(conn);
		const rollbackToSavepoint = conn.rollbackToSavepoint.bind(conn);
		conn.commit = async () => {
			await commit();
			if (state.staged) this.applyStaged(state.staged);
			this.clear(state);
		};
		conn.rollback = async () => {
			await rollback();
			this.clear(state);
		};
		conn.createSavepoint = async (index: number) => {
			await createSavepoint(index);
			state.snapshots.set(index, state.staged);
		};
		conn.releaseSavepoint = async (index: number) => {
			await releaseSavepoint(index);
			dropSnapshotsFrom(state, index);
		};
		conn.rollbackToSavepoint = async (index: number) => {
			await rollbackToSavepoint(index);
			state.staged = state.snapshots.get(index);
			dropSnapshotsFrom(state, index + 1);
		};
		return state;
	}

	private applyStaged(staged: NonNullable<ConnectionStamps['staged']>): void {
		if (staged.stamp === undefined) this.committedStamps.delete(staged.key);
		else this.committedStamps.set(staged.key, staged.stamp);
	}

	private clear(state: ConnectionStamps): void {
		state.staged = undefined;
		state.snapshots.clear();
	}
}

function qualifiedKey(schemaName: string, tableName: string): string {
	return `${schemaName}.${tableName}`.toLowerCase();
}

function dropSnapshotsFrom(state: ConnectionStamps, index: number): void {
	for (const depth of [...state.snapshots.keys()]) {
		if (depth >= index) state.snapshots.delete(depth);
	}
}
