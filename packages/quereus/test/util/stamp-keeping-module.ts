import { MemoryTableModule } from '../../src/index.js';
import type { Database } from '../../src/core/database.js';
import type { BackingHost } from '../../src/vtab/backing-host.js';
import type { VirtualTableConnection } from '../../src/vtab/connection.js';

/** What one connection has staged, and what it had staged when each savepoint was taken. */
interface ConnectionStamps {
	staged?: { key: string; stamp: string | undefined };
	snapshots: Map<number, ConnectionStamps['staged']>;
}

/**
 * A memory module whose backing host keeps derivation stamps the way the `BackingHost`
 * contract describes: a stamp staged on a connection commits with that connection's
 * `commit()`, and is discarded by its `rollback()` or by a rollback to a savepoint taken
 * before the stage. `replaceContents` voids the stored stamp. Committed stamps live in
 * {@link committedStamps}, keyed by lowercased `schema.table`.
 *
 * The backing connection the engine uses may be one a `select` registered, never handed out
 * by this host's `connect()`, so the transaction methods of a connection are wrapped the first
 * time a stamp is staged on it. A savepoint taken before that has no snapshot here, which is
 * exactly "taken before the stage".
 */
export class StampKeepingMemoryModule extends MemoryTableModule {
	readonly committedStamps = new Map<string, string>();
	private readonly connections = new Map<VirtualTableConnection, ConnectionStamps>();

	override getBackingHost(db: Database, schemaName: string, tableName: string): BackingHost | undefined {
		const inner = super.getBackingHost(db, schemaName, tableName);
		if (!inner) return undefined;
		const key = `${schemaName}.${tableName}`.toLowerCase();
		return {
			ownsConnection: conn => inner.ownsConnection(conn),
			connect: () => inner.connect(),
			applyMaintenance: (conn, ops) => inner.applyMaintenance(conn, ops),
			replaceContents: async (rows, onDuplicateKey) => {
				await inner.replaceContents(rows, onDuplicateKey);
				this.committedStamps.delete(key);
			},
			scanEffective: (conn, req) => inner.scanEffective(conn, req),
			readDerivationStamp: async () => this.committedStamps.get(key),
			stageDerivationStamp: (conn, stamp) => { this.track(conn).staged = { key, stamp }; },
		};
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

function dropSnapshotsFrom(state: ConnectionStamps, index: number): void {
	for (const depth of [...state.snapshots.keys()]) {
		if (depth >= index) state.snapshots.delete(depth);
	}
}
