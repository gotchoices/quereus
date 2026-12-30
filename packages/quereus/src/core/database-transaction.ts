/**
 * Transaction management for the Database.
 *
 * This module handles transaction lifecycle including:
 * - Explicit transactions (BEGIN/COMMIT/ROLLBACK)
 * - Implicit transactions (autocommit mode)
 * - Savepoint management
 * - Change log tracking for assertion evaluation
 * - Coordinating commits across virtual table connections
 */

import { createLogger } from '../common/logger.js';
import type { Row, SqlValue } from '../common/types.js';
import { encodeKeyTuple, decodeKeyTuple } from '../util/key-tuple-codec.js';
import { appendAll } from '../util/append-all.js';
import { QuereusError, TransactionActiveError } from '../common/errors.js';
import { StatusCode } from '../common/types.js';
import type { VirtualTableConnection } from '../vtab/connection.js';
import type { ChangedRow, DatabaseEventEmitter, DatabaseSchemaChangeEvent, TransactionOutcomeListener } from './database-events.js';
import type { DeferredConstraintQueue } from '../runtime/deferred-constraint-queue.js';
import type { AssertionViolation } from './database-assertions.js';
import type { TableSchema } from '../schema/table.js';

const log = createLogger('core:transaction');
const debugLog = log.extend('debug');
const errorLog = log.extend('error');

/**
 * Source of a transaction - explicit (SQL BEGIN) or implicit (autocommit).
 */
export type TransactionSource = 'explicit' | 'implicit';

/**
 * Interface for Database features needed by the TransactionManager.
 * This decouples the manager from the full Database class.
 */
export interface TransactionManagerContext {
	/** Get all active virtual table connections */
	getAllConnections(): VirtualTableConnection[];
	/** Whether `connection` is still registered. A loop that calls a list of connections
	 *  asks before each one: an earlier call may have removed it. */
	isConnectionRegistered(connection: VirtualTableConnection): boolean;
	/** Get the database event emitter */
	getEventEmitter(): DatabaseEventEmitter;
	/** The table a lowercased `schema.table` change-log key names in the current catalog. */
	findTableByKey(tableKey: string): TableSchema | undefined;
	/** Get the deferred constraint queue */
	getDeferredConstraints(): DeferredConstraintQueue;
	/** Run global assertions before commit. When `sink` is supplied (report
	 *  mode), violations are collected into it and the commit proceeds instead
	 *  of throwing on the first violation. */
	runGlobalAssertions(sink?: AssertionViolation[]): Promise<void>;
	/** Fire post-commit watchers (Database.watch). Errors logged, never rolled
	 *  back. Invoked after all connections commit but before the change log
	 *  is cleared. Does not wait for the promises handlers return. */
	runPostCommitWatchers(): Promise<void>;
	/** Called after a successful commit, before the change log is cleared. The callback
	 *  materializes per-table committed row counts only if a consumer wants them. */
	recordCommittedChangeCounts(counts: () => Map<string, number>): void;
	/** Called when work of the open transaction is undone: a rollback, a failed commit,
	 *  or a `rollback to savepoint`. Bookkeeping only — errors are logged, never thrown. */
	transactionRolledBack(): void;
	/** Maintained-table backing connections in the order they commit: a backing another
	 *  maintained table reads ahead of the backing reading it. Ties, and connections whose
	 *  table is not a maintained table (dropped in the transaction), keep input order, the
	 *  latter after the former. Throws on a dependency cycle (an impossible state). */
	orderBackingConnectionsForCommit(connections: readonly VirtualTableConnection[]): VirtualTableConnection[];
}

/**
 * Op kind for a captured row change.
 */
export type CapturedOp = 'insert' | 'update' | 'delete';

/**
 * Captured projection for one row change. PK plus the union of columns any
 * subscription has registered demand for; UPDATEs hold OLD/NEW pairs when a
 * captured column changed value.
 */
interface CapturedRow {
	op: CapturedOp;
	/** True when every change to the row came through the external-row ingestion seam. */
	remote: boolean;
	/** Projection of the OLD row (DELETE always, UPDATE when capture-relevant cols changed). */
	oldProjection?: SqlValue[];
	/** Projection of the NEW row (INSERT always, UPDATE when capture-relevant cols changed). */
	newProjection?: SqlValue[];
}

/**
 * Per-table capture specification — which non-PK columns to retain on each row
 * change. PK is always captured implicitly. Used by DeltaExecutor consumers to
 * register projection demand at plan-compile time.
 */
export interface CaptureSpec {
	/** Column indices on the base table (PK columns are always captured implicitly). */
	extraColumns: ReadonlySet<number>;
}

/** A change-log layer maps base table name → PK-tuple JSON → captured row. */
type ChangeLogLayer = Map<string, Map<string, CapturedRow>>;

/**
 * Per-base-table aggregated capture demand. Tracks the union of extraColumns
 * any active subscription has asked for, plus per-spec reference counts so
 * dispose handles correctly remove demand on dispose.
 */
interface TableCaptureDemand {
	/** Active CaptureSpecs (insertion order). */
	specs: Set<CaptureSpec>;
	/** Union of extraColumns across all active specs. */
	union: Set<number>;
}

/** What {@link TransactionManager.retireConnections} keeps about a connection. */
interface RetiredConnection {
	/** The module whose instance was replaced. */
	moduleName: string;
	/** Change-log keys of the tables whose changes the connection may hold. */
	writtenTables: readonly string[];
}

/**
 * Manages transaction state and lifecycle for a Database instance.
 *
 * Handles both explicit transactions (BEGIN/COMMIT/ROLLBACK) and implicit
 * transactions (autocommit). Coordinates transaction operations across all
 * active virtual table connections.
 */
export class TransactionManager {
	private isAutocommit = true;
	private inTransaction = false;
	private transactionSource: TransactionSource | null = null;
	/** Number of transactions begun so far, the open one included. */
	private transactionsBegun = 0;
	/** Resolves the promises {@link whenTransactionEnds} has handed out. */
	private endWaiters: Array<() => void> = [];
	/** Set by {@link stopWaitingForEnd}. */
	private waitsStopped = false;

	/**
	 * Per-transaction change tracking: base table → PK JSON → CapturedRow
	 *
	 * NOTE: also the commit-time answer to "does the row a deferred check was queued for
	 * still exist" ({@link changeLogRowExists}), looked up by the table key the write was
	 * recorded under. Not re-keyed on `alter table … rename to`, and the queued checks'
	 * identities are not either (`DeferredConstraintQueue.notifyTableRename`); re-key one
	 * and the other must follow, or the lookup misses and drops a check.
	 */
	private changeLog: ChangeLogLayer = new Map();
	/** Savepoint layers for change tracking */
	private changeLogLayers: ChangeLogLayer[] = [];

	/** Stack of active savepoint names (ordered by creation) */
	private savepointStack: string[] = [];

	/**
	 * Actions registered by {@link onUndo}, layered exactly like the change log: index 0
	 * holds the work done outside any savepoint, and each savepoint pushes one more.
	 */
	private undoLayers: Array<Array<() => void>> = [[]];

	/** Per-base-table projection capture demand registered by DeltaExecutor consumers. */
	private captureDemand = new Map<string, TableCaptureDemand>();

	/**
	 * Connections this manager has begun and not yet committed or rolled back. Every
	 * engine commit and rollback call is made through it, which is what keeps each
	 * connection to exactly one of them per begin (docs/invariants.md TXN-001).
	 * Emptied when a transaction ends. A connection removed from the registry while
	 * open stays in the set but is filtered out by {@link openParticipants}.
	 */
	private readonly openConnections = new Set<VirtualTableConnection>();
	/**
	 * Open connections of a module instance that was replaced in this transaction
	 * ({@link retireConnections}). They have left the registry and are never committed;
	 * each gets its rollback when the transaction ends, whichever way it ends.
	 */
	private readonly retiredConnections = new Map<VirtualTableConnection, RetiredConnection>();
	/**
	 * The table renames of this transaction, in order, as lowercased `schema.table` names.
	 * Kept across a rollback to a savepoint, because the catalog keeps the rename too.
	 */
	private readonly tableRenames: Array<{ from: string; to: string }> = [];
	/**
	 * Connections the engine has resolved as a maintained table's backing connection in
	 * this transaction ({@link markBackingConnection}); they commit after every other
	 * connection. Emptied when a transaction ends, as {@link openConnections} is: a
	 * connection outlives its table's derivation (`alter table … drop maintained`), and a
	 * stale mark would commit that now-plain table after the maintained tables reading it.
	 */
	private readonly backingConnections = new Set<VirtualTableConnection>();
	/**
	 * True for the whole of {@link commitTransaction} and {@link rollbackTransaction}:
	 * assertion and deferred-constraint evaluation, the commit loop, post-commit
	 * watchers, the rollbacks. A connection registered meanwhile receives no calls
	 * for the closing transaction and joins at the next begin.
	 */
	private closingTransaction = false;
	/** Flag indicating we're in a coordinated multi-connection commit */
	private inCoordinatedCommit = false;

	/** Sink the next commit's global-assertion pass collects violations into
	 *  instead of throwing (report mode). Installed by the external-row
	 *  ingestion seam right before its implicit commit and consumed-and-cleared
	 *  by {@link commitTransaction}; null for every ordinary commit. */
	private pendingCommitAssertionSink: AssertionViolation[] | null = null;

	constructor(private readonly ctx: TransactionManagerContext) {}

	// ============================================================================
	// Transaction State Queries
	// ============================================================================

	/** Whether the database is in autocommit mode */
	getAutocommit(): boolean {
		return this.isAutocommit;
	}

	/** Whether a transaction is currently active */
	isInTransaction(): boolean {
		return this.inTransaction;
	}

	/**
	 * Identifies the open transaction among all this manager has run, or undefined when none is
	 * open. Still set while that transaction's connections are committing or rolling back.
	 */
	openTransactionId(): number | undefined {
		return this.inTransaction ? this.transactionsBegun : undefined;
	}

	/**
	 * Resolves when the open transaction has committed or rolled back, failed commit included,
	 * or when the database closes. Resolves at once when none is open.
	 *
	 * It resolves inside the execution-mutex hold that ends the transaction, and another
	 * transaction can begin before the caller gets the mutex, so the caller must look again
	 * once it has it.
	 */
	whenTransactionEnds(): Promise<void> {
		if (!this.inTransaction || this.waitsStopped) return Promise.resolve();
		return new Promise(resolve => { this.endWaiters.push(resolve); });
	}

	/** The database is closing, so the open transaction may never end: resolve every wait, later ones included. */
	stopWaitingForEnd(): void {
		this.waitsStopped = true;
		this.releaseEndWaiters();
	}

	private releaseEndWaiters(): void {
		const waiters = this.endWaiters;
		this.endWaiters = [];
		for (const resolve of waiters) resolve();
	}

	/** Get the source of the current transaction, or null if not in a transaction */
	getTransactionSource(): TransactionSource | null {
		return this.transactionSource;
	}

	/**
	 * Install (or clear, with `null`) the sink the NEXT commit's global-assertion
	 * pass collects violations into instead of throwing. The external-row
	 * ingestion seam sets this immediately before its seam-owned implicit commit
	 * and clears it in a finally; {@link commitTransaction} also consumes-and-
	 * clears it, so an ordinary commit is never left in collect mode.
	 */
	setPendingCommitAssertionSink(sink: AssertionViolation[] | null): void {
		this.pendingCommitAssertionSink = sink;
	}

	/** Check if we're in an implicit transaction */
	isImplicitTransaction(): boolean {
		return this.transactionSource === 'implicit';
	}

	/** Check if we're in a coordinated commit (allows sibling layer validation) */
	isInCoordinatedCommit(): boolean {
		return this.inCoordinatedCommit;
	}

	/**
	 * Current savepoint stack depth (number of active savepoints). The depths
	 * {@link joinConnection} replays onto a connection that joins mid-transaction.
	 */
	getActiveSavepointDepth(): number {
		return this.savepointStack.length;
	}

	// ============================================================================
	// Transaction Control
	// ============================================================================

	/**
	 * Begins a transaction on all active connections.
	 * Called by both explicit BEGIN and implicit transaction start.
	 */
	async beginTransaction(source: TransactionSource): Promise<void> {
		if (this.inTransaction) {
			if (source === 'explicit') {
				if (this.transactionSource === 'implicit') {
					// Upgrade implicit to explicit
					debugLog('Upgrading implicit transaction to explicit (BEGIN encountered).');
					this.transactionSource = 'explicit';
					// NOTE: held cardinality observations survive the upgrade (same transaction),
					// but this clear forgets which tables were written before it, so a pre-upgrade
					// write after an observation would no longer veto that observation at commit.
					// Unreached today — every implicit transaction ends with its statement — if
					// BEGIN can ever run inside one that wrote, keep the written-table set here.
					this.clearChangeLog();
					return;
				}
				throw new TransactionActiveError();
			}
			// Implicit while already in a transaction - no-op
			return;
		}

		debugLog(`Beginning ${source} transaction.`);

		// Start batching events for this transaction
		this.ctx.getEventEmitter().startBatch();

		// Marked active before any connection begins, so a connection registered while
		// another's begin() is awaited joins through joinConnection rather than being
		// missed by the snapshot this loop iterates.
		this.inTransaction = true;
		this.transactionsBegun++;
		this.isAutocommit = false;
		this.transactionSource = source;

		try {
			for (const connection of this.ctx.getAllConnections()) {
				await this.joinConnection(connection);
			}
		} catch (error) {
			// The connections already begun are owed a rollback, and the caller must
			// not be left inside a transaction only some connections joined.
			await this.rollbackTransaction();
			throw error;
		}

		if (source === 'explicit') {
			this.clearChangeLog();
		}
	}

	/**
	 * Brings a registered connection into the active transaction: `begin()`, then
	 * the active savepoint depths. Does nothing when no transaction is active, when
	 * the active one is closing (the connection then joins at the next begin), when
	 * the connection is already open, or when it has left the registry, since nothing
	 * would later end what `begin()` started. A rejected `begin()` propagates and leaves
	 * the connection idle.
	 */
	async joinConnection(connection: VirtualTableConnection): Promise<void> {
		if (!this.inTransaction || this.openConnections.has(connection)) return;
		if (!this.ctx.isConnectionRegistered(connection)) return;
		if (this.closingTransaction) {
			debugLog(`Connection ${connection.connectionId} registered while its transaction is closing; it joins at the next begin.`);
			return;
		}

		// Marked open before the await, so a second join of the same object cannot begin it twice.
		this.openConnections.add(connection);
		try {
			await connection.begin();
		} catch (error) {
			this.openConnections.delete(connection);
			this.retiredConnections.delete(connection);
			errorLog(`Error beginning transaction on connection ${connection.connectionId}: %O`, error);
			throw error;
		}
		await this.replaySavepoints(connection);
	}

	/**
	 * Replays the active savepoint stack onto a connection that has just begun, so
	 * release / rollback-to broadcasts targeting earlier depths are in range on it.
	 * Modules that register connections lazily (memory, isolation, any vtab whose
	 * connection appears on first read or write) would otherwise see an empty stack
	 * while the engine broadcasts depths above zero.
	 */
	private async replaySavepoints(connection: VirtualTableConnection): Promise<void> {
		const activeDepth = this.savepointStack.length;
		for (let depth = 0; depth < activeDepth; depth++) {
			try {
				await connection.createSavepoint(depth);
			} catch (error) {
				// NOTE: a rejected replay leaves this connection short of savepoint depths, so a
				// later release / rollback-to broadcast is out of range on it. No in-tree module's
				// createSavepoint rejects; if one appears, fail the registration and roll this
				// connection back instead of continuing.
				errorLog(`Error replaying savepoint depth ${depth} on connection ${connection.connectionId}: %O`, error);
			}
		}
	}

	/**
	 * Records `connection` as a maintained table's backing connection, so the commit loop
	 * reaches it after every source connection ({@link commitOrder}). Idempotent.
	 */
	markBackingConnection(connection: VirtualTableConnection): void {
		this.backingConnections.add(connection);
	}

	/** The registered connections that are open, in registration order. */
	private openParticipants(): VirtualTableConnection[] {
		return this.ctx.getAllConnections().filter(connection => this.openConnections.has(connection));
	}

	/**
	 * The order the commit loop reaches the open participants in (docs/mv-backing-host.md
	 * § Cross-module atomicity), registration order within each tier:
	 *
	 * 1. covering connections — their commit writes into other modules' tables, which must
	 *    still be open to take those rows into the same commit;
	 * 2. ordinary connections;
	 * 3. backing connections, in source-dependency order — so every source write a backing
	 *    derives from has been committed before the backing connection's commit runs.
	 *
	 * A backing connection that is also covering goes in tier 3: its own table's rows are
	 * derived from the sources the earlier tiers commit.
	 */
	private commitOrder(participants: readonly VirtualTableConnection[]): VirtualTableConnection[] {
		const covering: VirtualTableConnection[] = [];
		const ordinary: VirtualTableConnection[] = [];
		const backing: VirtualTableConnection[] = [];
		for (const connection of participants) {
			if (this.backingConnections.has(connection)) backing.push(connection);
			else if (connection.isCovering) covering.push(connection);
			else ordinary.push(connection);
		}
		// NOTE: computes the catalog-wide MV dependency order on every commit with ≥2 open backings; if catalogs with many maintained tables show it in profiles, cache the order and invalidate on schema change.
		const orderedBacking = backing.length > 1 ? this.ctx.orderBackingConnectionsForCommit(backing) : backing;
		return [...covering, ...ordinary, ...orderedBacking];
	}

	/**
	 * Commits each open participant in turn, in {@link commitOrder} — sequentially, to
	 * avoid races with layer promotion. The order is computed before the first commit, so
	 * an error computing it leaves every connection open for the caller's rollback. A
	 * connection leaves the open set when its commit resolves. One whose commit rejects
	 * stays in it, so the caller's rollback reaches that connection and those not yet
	 * committed, and none that already committed. One that an earlier commit removed from
	 * the registry is skipped (docs/invariants.md TXN-001): the isolation layer's flush
	 * removes the connections of the staging tables it destroys. One whose module was
	 * replaced meanwhile fails the commit if it holds changes.
	 */
	private async commitOpenConnections(): Promise<void> {
		const order = this.commitOrder(this.openParticipants());
		// Relaxes layer validation for sibling layers while the loop runs.
		this.inCoordinatedCommit = true;
		try {
			for (const connection of order) {
				this.assertNoRetiredChanges();
				if (!this.ctx.isConnectionRegistered(connection)) continue;
				try {
					await connection.commit();
				} catch (error) {
					errorLog(`Error committing transaction on connection ${connection.connectionId}: %O`, error);
					throw error;
				}
				this.openConnections.delete(connection);
				this.retiredConnections.delete(connection);
			}
		} finally {
			this.inCoordinatedCommit = false;
		}
	}

	/**
	 * Takes over the connections of a module instance that has just been replaced, which the
	 * caller has removed from the registry. Those that are open stay with the transaction:
	 * they are rolled back when it ends, and while the transaction has changes that one of
	 * them may hold it cannot be committed ({@link assertNoRetiredChanges}), because the old
	 * instance and the new one cannot commit together.
	 *
	 * A change made after the replacement went to the new instance and does not count, except
	 * while a statement is running: that one may go on writing through the old instance.
	 *
	 * @param connections Each with the change-log keys ({@link changeLogKeysOf}) of the tables
	 *   it can belong to
	 * @param statementRunning Whether the execution mutex is held
	 */
	retireConnections(
		moduleName: string,
		connections: ReadonlyMap<VirtualTableConnection, readonly string[]>,
		statementRunning: boolean,
	): void {
		// The log does not say which module a table it names was in, so changes to one that is
		// gone count. One renamed in this transaction is not gone: `connections` names it.
		const dropped = [...this.getChangedRowCounts().keys()]
			.filter(key => !this.ctx.findTableByKey(key) && !this.tableRenames.some(rename => rename.from === key));
		for (const [connection, tables] of connections) {
			if (!this.openConnections.delete(connection)) continue;
			const written = statementRunning ? tables : tables.filter(key => this.hasChangeLogEntry(key));
			this.retiredConnections.set(connection, { moduleName, writtenTables: [...written, ...dropped] });
		}
	}

	/** Throws when the transaction still has changes that a retired connection may hold. */
	private assertNoRetiredChanges(): void {
		for (const { moduleName, writtenTables } of this.retiredConnections.values()) {
			const table = writtenTables.find(key => this.hasChangeLogEntry(key));
			if (table === undefined) continue;
			throw new QuereusError(
				`Cannot commit: module '${moduleName}' was replaced while this transaction was open, and the changes the transaction `
					+ `made to '${table}' through the replaced instance cannot be saved. The transaction is rolled back; run it again.`,
				StatusCode.ERROR,
			);
		}
	}

	/**
	 * Rolls back every open participant and every retired connection. A participant that
	 * an earlier call removed from the registry is skipped, as in {@link commitOpenConnections}.
	 */
	private async rollbackOpenConnections(): Promise<void> {
		const participants = this.openParticipants().map(async connection => {
			this.openConnections.delete(connection);
			if (this.ctx.isConnectionRegistered(connection)) await this.rollbackConnection(connection);
		});
		await Promise.all([...participants, this.rollbackRetiredConnections()]);
	}

	/** Gives every retired connection the rollback it is owed. */
	private async rollbackRetiredConnections(): Promise<void> {
		const retired = [...this.retiredConnections.keys()];
		this.retiredConnections.clear();
		await Promise.all(retired.map(connection => this.rollbackConnection(connection)));
	}

	/**
	 * Isolated, so a connection that throws, synchronously included, cannot keep others from
	 * being reached. The failure is logged, never rethrown.
	 */
	private async rollbackConnection(connection: VirtualTableConnection): Promise<void> {
		try {
			await connection.rollback();
		} catch (error) {
			errorLog(`Error rolling back transaction on connection ${connection.connectionId}: %O`, error);
		}
	}

	/** Returns the manager to autocommit. Runs in a `finally` on every path that ends a transaction. */
	private resetToAutocommit(): void {
		this.inTransaction = false;
		this.isAutocommit = true;
		this.transactionSource = null;
		this.closingTransaction = false;
		this.openConnections.clear();
		this.retiredConnections.clear();
		this.tableRenames.length = 0;
		this.backingConnections.clear();
		this.clearChangeLog();
		this.undoLayers = [[]];
		this.releaseEndWaiters();
	}

	/**
	 * Commits the current transaction on all connections.
	 * Runs deferred constraints and assertions before committing.
	 */
	async commitTransaction(): Promise<void> {
		if (!this.inTransaction) {
			debugLog('No transaction to commit (already in autocommit mode).');
			return;
		}

		debugLog(`Committing ${this.transactionSource} transaction.`);

		// Consume the pending report-mode sink read-and-clear: even if this commit
		// fails for another reason (a connection commit error, a deferred row
		// constraint), the NEXT ordinary commit must throw on violation as usual.
		const assertionSink = this.pendingCommitAssertionSink;
		this.pendingCommitAssertionSink = null;

		this.closingTransaction = true;
		let commitSucceeded = false;
		const outcomes: TransactionOutcomeListener[] = [];
		try {
			// First, so that no check below runs against rows only the old instance can see.
			this.assertNoRetiredChanges();

			// Evaluate global assertions and deferred row constraints BEFORE
			// committing. With a sink (report mode) a violation is collected and the
			// commit proceeds — derived effects land and watch dispatches; with none
			// (default) the first violation throws into the catch below and rolls
			// back, discarding batched events.
			await this.ctx.runGlobalAssertions(assertionSink ?? undefined);
			await this.ctx.getDeferredConstraints().runDeferredRows(
				identity => this.changeLogRowExists(identity.tableKey, identity.primaryKey));

			await this.announceCommit(outcomes);
			await this.commitOpenConnections();
			commitSucceeded = true;
			await this.rollbackRetiredConnections();

			// Fire post-commit watchers while the change log is still alive.
			// Errors are swallowed inside the manager — watchers do not roll
			// back the commit.
			try {
				await this.ctx.runPostCommitWatchers();
			} catch (err) {
				errorLog('Post-commit watcher dispatch threw: %O', err);
			}

			// Commit bookkeeping (auto-analyze staleness, held cardinality
			// observations), same window: the change log is still alive. The counts
			// map is thunked so it is never materialized when no consumer wants it,
			// and the whole call is isolated — a bookkeeping error must never fail a
			// transaction that has committed.
			try {
				this.ctx.recordCommittedChangeCounts(() => this.getChangedRowCounts());
			} catch (err) {
				errorLog('Commit bookkeeping threw: %O', err);
			}

			// Materialized views are NOT a post-commit consumer: each is row-time
			// maintained synchronously at the DML boundary, so its backing table is
			// already current, and its connection committed after the source write's
			// (commitOrder).
		} catch (e) {
			// A failed assertion, deferred constraint or connection commit: roll back
			// what is still open. Connections that already committed stay committed.
			await this.rollbackOpenConnections();
			this.runUndoActions(this.undoLayers.flat());
			this.notifyRolledBack();
			throw e;
		} finally {
			this.resetToAutocommit();

			// Flush or discard batched events based on commit success
			if (commitSucceeded) {
				this.ctx.getEventEmitter().flushBatch();
			} else {
				this.ctx.getEventEmitter().discardBatch();
			}
			this.ctx.getEventEmitter().reportOutcome(outcomes, commitSucceeded);
		}
	}

	/** Runs the `onBeforeTransactionCommit` listeners, unless the transaction changed nothing. */
	private async announceCommit(outcomes: TransactionOutcomeListener[]): Promise<void> {
		const emitter = this.ctx.getEventEmitter();
		if (!emitter.hasBeforeCommitListeners()) return;
		const schemaEvents = emitter.batchedSchemaChanges();
		const changedRows = this.getChangedRows(schemaEvents);
		if (changedRows.length + schemaEvents.length === 0) return;
		await emitter.announceCommit({ changedRows, schemaEvents }, outcomes);
	}

	/**
	 * Rolls back the current transaction on all connections.
	 */
	async rollbackTransaction(): Promise<void> {
		if (!this.inTransaction) {
			debugLog('No transaction to rollback (already in autocommit mode).');
			return;
		}

		debugLog(`Rolling back ${this.transactionSource} transaction.`);

		// The state reset runs in a `finally` so a rollback that throws still leaves
		// the manager in autocommit, matching commitTransaction. Without it, a throw
		// here would release the execution mutex with `inTransaction` still true and
		// the next queued caller would run inside a transaction nobody owns — the
		// exact stranding an atomic `exec` batch exists to prevent.
		this.closingTransaction = true;
		try {
			await this.rollbackOpenConnections();

			// Discard batched events on rollback
			this.ctx.getEventEmitter().discardBatch();
		} finally {
			const undone = this.undoLayers.flat();
			this.resetToAutocommit();
			this.runUndoActions(undone);
			this.notifyRolledBack();
		}
	}

	/**
	 * Registers an action to run if the work done so far in the open transaction is
	 * undone: by a rollback, a failed commit, or a `rollback to savepoint` that discards
	 * the savepoint layer the action was registered in. A commit drops it unrun, and so
	 * does a `release` (the action moves to the enclosing layer). For state the
	 * connections cannot roll back — a catalog flag — whose change describes rows they
	 * can. Ignored outside a transaction. Actions run newest first; one that throws is
	 * logged and does not stop the rest.
	 */
	onUndo(action: () => void): void {
		if (!this.inTransaction) return;
		this.undoLayers[this.undoLayers.length - 1].push(action);
	}

	private runUndoActions(actions: ReadonlyArray<() => void>): void {
		for (let i = actions.length - 1; i >= 0; i--) {
			try {
				actions[i]();
			} catch (err) {
				errorLog('Undo action threw: %O', err);
			}
		}
	}

	/**
	 * Commits one connection ahead of its transaction, for a caller whose later
	 * steps read that connection's rows as committed, then brings it back into the
	 * transaction. The connection sees begin, commit (`commitEarly` if it has one),
	 * begin, and later the transaction's own commit or rollback: one of those per begin.
	 *
	 * A failure rolls the whole transaction back and rethrows. A connection whose
	 * commit rejected can only take a rollback, so failing the statement alone
	 * would leave an explicit transaction running on a connection that can no
	 * longer take part in it.
	 *
	 * The failure may be the re-begin, by which time the rows are committed and the
	 * rollback cannot take them back. `onCommitted` runs as soon as the commit has
	 * resolved, so a caller whose cleanup depends on whether the rows landed can
	 * tell the two failures apart.
	 */
	async commitConnectionEarly(connection: VirtualTableConnection, onCommitted?: () => void): Promise<void> {
		if (!this.openConnections.has(connection)) {
			throw new QuereusError(
				`Internal error: early commit of connection ${connection.connectionId}, which is not open in the current transaction`,
				StatusCode.INTERNAL,
			);
		}

		try {
			this.assertNoRetiredChanges();
			if (connection.commitEarly) await connection.commitEarly();
			else await connection.commit();
			this.openConnections.delete(connection);
			this.retiredConnections.delete(connection);
			onCommitted?.();
			await this.joinConnection(connection);
		} catch (error) {
			errorLog(`Error committing connection ${connection.connectionId} ahead of its transaction: %O`, error);
			await this.rollbackTransaction();
			throw error;
		}
	}

	/** Tell the context work was undone, isolated like commit bookkeeping. */
	private notifyRolledBack(): void {
		try {
			this.ctx.transactionRolledBack();
		} catch (err) {
			errorLog('Rollback bookkeeping threw: %O', err);
		}
	}

	/**
	 * Ensures we're in a transaction. If in autocommit mode, starts an implicit transaction.
	 */
	async ensureTransaction(): Promise<void> {
		if (!this.inTransaction && this.isAutocommit) {
			await this.beginTransaction('implicit');
		}
	}

	/**
	 * Commits if we're in an implicit transaction.
	 */
	async autocommitIfNeeded(): Promise<void> {
		if (this.transactionSource === 'implicit') {
			await this.commitTransaction();
		}
	}

	/**
	 * Rolls back if we're in an implicit transaction (on error).
	 */
	async autorollbackIfNeeded(): Promise<void> {
		if (this.transactionSource === 'implicit') {
			await this.rollbackTransaction();
		}
	}

	/**
	 * Upgrades an implicit transaction to explicit.
	 * Used when SAVEPOINT is encountered.
	 */
	upgradeToExplicitTransaction(): void {
		if (this.transactionSource === 'implicit') {
			debugLog('Upgrading implicit transaction to explicit (savepoint encountered).');
			this.transactionSource = 'explicit';
		}
	}

	// ============================================================================
	// Capture Spec Registration
	// ============================================================================

	/**
	 * Register projection capture demand for a base table. Future record calls
	 * for that table will retain values for the union of registered columns
	 * (PK is always retained implicitly). Returns a dispose handle that removes
	 * this spec from the demand set.
	 */
	registerCaptureSpec(baseTable: string, spec: CaptureSpec): () => void {
		const key = baseTable.toLowerCase();
		let demand = this.captureDemand.get(key);
		if (!demand) {
			demand = { specs: new Set(), union: new Set() };
			this.captureDemand.set(key, demand);
		}
		demand.specs.add(spec);
		for (const c of spec.extraColumns) demand.union.add(c);

		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			const d = this.captureDemand.get(key);
			if (!d) return;
			d.specs.delete(spec);
			if (d.specs.size === 0) {
				this.captureDemand.delete(key);
			} else {
				// Recompute union from remaining specs
				const u = new Set<number>();
				for (const s of d.specs) {
					for (const c of s.extraColumns) u.add(c);
				}
				d.union = u;
			}
		};
	}

	// ============================================================================
	// Change Log Management
	// ============================================================================
	// NOTE: the change log and its savepoint layers are a separate concern from the
	// connection lifecycle above and take up about 400 of this file's 1,000 lines.
	// If either half grows further, move the change log into its own module.

	/**
	 * Serialize a tuple of SqlValues for stable Map keying.
	 *
	 * Uses the reversible, type-faithful {@link encodeKeyTuple} codec so a bigint
	 * PK (any integer beyond `Number.MAX_SAFE_INTEGER`) no longer crashes the
	 * write, blobs round-trip, and a JSON-object PK component keeps its canonical
	 * (recursive object-key-sorted) form — reorder-equal objects still coalesce to
	 * one change-log entry. Numeric type identity is preserved (bigint stays
	 * distinct from number); see the codec's NOTE for the coalescing tripwire.
	 */
	private serializeKeyTuple(values: readonly SqlValue[]): string {
		return encodeKeyTuple(values);
	}

	/** The active (top) layer that should receive change records. */
	private activeLayer(): ChangeLogLayer {
		return this.changeLogLayers.length > 0
			? this.changeLogLayers[this.changeLogLayers.length - 1]
			: this.changeLog;
	}

	/** Project a row onto the given column indices. */
	private projectRow(row: Row, columns: readonly number[]): SqlValue[] {
		const out: SqlValue[] = [];
		for (const i of columns) out.push(row[i] as SqlValue);
		return out;
	}

	/**
	 * Build the OLD/NEW projection columns for a base table — PK indices first,
	 * then any registered extraColumns not already in the PK, preserving a
	 * deterministic order. Returns a tuple of indices used for projection.
	 */
	private captureColumnsFor(base: string, pkIndices: readonly number[]): number[] {
		const demand = this.captureDemand.get(base);
		const cols: number[] = [...pkIndices];
		if (demand && demand.union.size > 0) {
			const seen = new Set<number>(pkIndices);
			for (const c of demand.union) {
				if (!seen.has(c)) {
					cols.push(c);
					seen.add(c);
				}
			}
		}
		return cols;
	}

	/**
	 * Merge an incoming op into the active layer with last-write-wins semantics:
	 *  - INSERT after DELETE → UPDATE (rare; same PK reappears with new values)
	 *  - UPDATE after INSERT → INSERT (newProjection updated in place)
	 *  - DELETE after INSERT → drop entry (net no-op)
	 *  - DELETE after UPDATE → DELETE with carrying-over oldProjection from the first OLD
	 *  - INSERT/UPDATE chains preserve the original `oldProjection` so the OLD
	 *    state seen at the start of the layer is never overwritten by later
	 *    intra-layer activity on the same PK.
	 */
	private mergeRecord(base: string, pkKey: string, incoming: CapturedRow): void {
		const layer = this.activeLayer();
		this.mergeRecordInto(layer, base.toLowerCase(), pkKey, incoming);
	}

	/**
	 * Same merge state machine as `mergeRecord`, but writes to an arbitrary
	 * target layer. Used both for normal record paths (via `mergeRecord`) and
	 * for savepoint RELEASE (merging the released layer into its parent), so
	 * the two paths cannot drift.
	 */
	private mergeRecordInto(layer: ChangeLogLayer, lower: string, pkKey: string, incoming: CapturedRow): void {
		let tableMap = layer.get(lower);
		if (!tableMap) {
			tableMap = new Map();
			layer.set(lower, tableMap);
		}
		const existing = tableMap.get(pkKey);
		if (!existing) {
			tableMap.set(pkKey, incoming);
			return;
		}
		const prev = existing.op;
		const next = incoming.op;
		const remote = existing.remote && incoming.remote;
		existing.remote = remote;
		if (prev === 'insert' && next === 'delete') {
			tableMap.delete(pkKey);
			return;
		}
		if (prev === 'insert' && next === 'update') {
			existing.newProjection = incoming.newProjection ?? existing.newProjection;
			return;
		}
		if (prev === 'insert' && next === 'insert') {
			existing.newProjection = incoming.newProjection ?? existing.newProjection;
			return;
		}
		if (prev === 'update' && next === 'update') {
			// Preserve the earliest oldProjection (existing) and pick up the
			// latest newProjection (incoming).
			existing.newProjection = incoming.newProjection ?? existing.newProjection;
			return;
		}
		if (prev === 'update' && next === 'delete') {
			existing.op = 'delete';
			existing.newProjection = undefined;
			return;
		}
		if (prev === 'delete' && next === 'insert') {
			existing.op = 'update';
			existing.newProjection = incoming.newProjection;
			return;
		}
		if (prev === 'delete' && next === 'delete') {
			// Idempotent: a second delete with the same PK can't happen against
			// committed state, but keep the existing oldProjection.
			return;
		}
		// Defensive fallback for any unanticipated combination — replace.
		tableMap.set(pkKey, { ...incoming, remote });
	}

	/**
	 * Merge a savepoint layer into its parent: all of it or, when it throws, none of it.
	 * `source` must be discarded afterwards, because `target` takes over its row maps.
	 *
	 * A table `target` has no entry for moves over whole, even with no records left: the
	 * entry says the transaction wrote the table (see {@link getChangedRowCounts}).
	 * Otherwise a key both layers hold goes through {@link mergeRecordInto}, which keeps this
	 * consistent with the record path — in particular, an UPDATE-after-UPDATE preserves the
	 * parent layer's `oldProjection`, so per-group dispatch still sees the row's
	 * pre-savepoint state.
	 *
	 * Only adding a key can throw: V8 limits the entries of one Map (8,388,608 on Node 24).
	 * So the keys `target` lacks go in first, and come out again on a failure. A record for a
	 * key `target` holds may drop it, and {@link changeLogRowExists} would then report the
	 * row gone and lose the enclosing savepoint's check, so those wait until the rest is in.
	 */
	private mergeLayerInto(target: ChangeLogLayer, source: ChangeLogLayer): void {
		const held: Array<[table: string, pkKey: string, record: CapturedRow]> = [];
		try {
			for (const [table, rowMap] of source) {
				const targetRows = target.get(table);
				if (!targetRows) {
					target.set(table, rowMap);
					continue;
				}
				for (const [pkKey, record] of rowMap) {
					if (targetRows.has(pkKey)) held.push([table, pkKey, record]);
					else targetRows.set(pkKey, record);
				}
			}
		} catch (e) {
			this.removeRecordsOf(source, target);
			throw e;
		}
		for (const [table, pkKey, record] of held) this.mergeRecordInto(target, table, pkKey, record);
	}

	/** Take out of `target` the row maps and record objects it shares with `source`. */
	private removeRecordsOf(source: ChangeLogLayer, target: ChangeLogLayer): void {
		for (const [table, rowMap] of source) {
			const targetRows = target.get(table);
			if (!targetRows) continue;
			if (targetRows === rowMap) {
				target.delete(table);
				continue;
			}
			for (const [pkKey, record] of rowMap) {
				if (targetRows.get(pkKey) === record) targetRows.delete(pkKey);
			}
		}
	}

	/** Record an INSERT operation, capturing the new row's projected columns. */
	recordInsert(baseTable: string, newRow: Row, pkIndices: readonly number[], remote = false): void {
		const lower = baseTable.toLowerCase();
		const cols = this.captureColumnsFor(lower, pkIndices);
		const pkProjection = this.projectRow(newRow, pkIndices);
		const newProjection = this.projectRow(newRow, cols);
		this.mergeRecord(lower, this.serializeKeyTuple(pkProjection), {
			op: 'insert',
			remote,
			newProjection,
		});
	}

	/** Record a DELETE operation, capturing the old row's projected columns. */
	recordDelete(baseTable: string, oldRow: Row, pkIndices: readonly number[], remote = false): void {
		const lower = baseTable.toLowerCase();
		const cols = this.captureColumnsFor(lower, pkIndices);
		const pkProjection = this.projectRow(oldRow, pkIndices);
		const oldProjection = this.projectRow(oldRow, cols);
		this.mergeRecord(lower, this.serializeKeyTuple(pkProjection), {
			op: 'delete',
			remote,
			oldProjection,
		});
	}

	/**
	 * Record an UPDATE operation. When the PK changes value, this is recorded
	 * as a DELETE of the old PK followed by an INSERT of the new PK. Otherwise
	 * it is recorded as a single UPDATE with both projections.
	 *
	 * NOTE: "changes value" here is `encodeKeyTuple` identity, which is value-based and
	 * collation-BLIND — deliberately coarser than the data-event contract's relocation test
	 * (`primaryKeyRelocated` in runtime/emit/dml-executor.ts), which asks the primary key's
	 * own comparator. So a case-only rewrite under a `NOCASE` key splits here while the
	 * `onDataChange` channel keeps it one in-place update. Harmless for this log's purpose —
	 * it drives re-evaluation, and naming both key spellings is over-broad, never wrong. If a
	 * consumer ever treats a change-log split as an assertion that the row MOVED, share the
	 * comparator instead of the encoder.
	 */
	recordUpdate(baseTable: string, oldRow: Row, newRow: Row, pkIndices: readonly number[], remote = false): void {
		const lower = baseTable.toLowerCase();
		const cols = this.captureColumnsFor(lower, pkIndices);
		const oldPk = this.projectRow(oldRow, pkIndices);
		const newPk = this.projectRow(newRow, pkIndices);
		const oldPkKey = this.serializeKeyTuple(oldPk);
		const newPkKey = this.serializeKeyTuple(newPk);
		const oldProjection = this.projectRow(oldRow, cols);
		const newProjection = this.projectRow(newRow, cols);
		if (oldPkKey === newPkKey) {
			this.mergeRecord(lower, oldPkKey, { op: 'update', remote, oldProjection, newProjection });
		} else {
			// PK changed: delete-then-insert semantics so per-group/per-row
			// dispatch sees both keys.
			this.mergeRecord(lower, oldPkKey, { op: 'delete', remote, oldProjection });
			this.mergeRecord(lower, newPkKey, { op: 'insert', remote, newProjection });
		}
	}

	/**
	 * Whether the row this transaction wrote at `pkKey` (an {@link encodeKeyTuple} key) in
	 * `baseTable` exists as the transaction now stands. The newest layer holding the key
	 * decides — `insert` / `update` exist, `delete` is gone — and a key no layer holds is
	 * gone: the row was inserted and deleted again, or its write never landed.
	 *
	 * Only meaningful for a key the transaction wrote, which is every key a deferred
	 * INSERT/UPDATE check is queued for. A write the log misses errs toward running a
	 * check: a delete it misses leaves the row present.
	 */
	changeLogRowExists(baseTable: string, pkKey: string): boolean {
		const lower = baseTable.toLowerCase();
		for (let i = this.changeLogLayers.length - 1; i >= 0; i--) {
			const record = this.changeLogLayers[i].get(lower)?.get(pkKey);
			if (record) return record.op !== 'delete';
		}
		const record = this.changeLog.get(lower)?.get(pkKey);
		return record !== undefined && record.op !== 'delete';
	}

	/** Get the set of changed base tables */
	getChangedBaseTables(): Set<string> {
		const result = new Set<string>();
		const collect = (m: ChangeLogLayer) => {
			for (const [t, rowMap] of m) {
				if (rowMap.size > 0) result.add(t);
			}
		};
		collect(this.changeLog);
		for (const layer of this.changeLogLayers) collect(layer);
		return result;
	}

	/**
	 * Per-table count of distinct changed primary keys across the base layer and
	 * every live savepoint layer. Cheap: one `Map.size` read per table per layer,
	 * so the whole reading is O(tables × layers) with no scan.
	 *
	 * Inherits the change log's coalescing — ten updates to one row count as one,
	 * and an insert followed by a delete of the same key counts zero. That makes
	 * this a *distinct rows touched* measure. A table written whose changes all
	 * cancelled out still appears, with count 0: the key set is every table the
	 * transaction wrote, which held cardinality observations rely on.
	 *
	 * Deliberately approximate across layers: the same key changed in two live
	 * savepoint layers is counted twice. Deduplicating would cost a scan of every
	 * key, and the only consumer is a staleness heuristic, not an invariant.
	 */
	getChangedRowCounts(): Map<string, number> {
		const result = new Map<string, number>();
		const collect = (m: ChangeLogLayer): void => {
			for (const [t, rowMap] of m) {
				result.set(t, (result.get(t) ?? 0) + rowMap.size);
			}
		};
		collect(this.changeLog);
		for (const layer of this.changeLogLayers) collect(layer);
		return result;
	}

	/**
	 * Whether `baseTable` (`schema.table`) is a key of {@link getChangedRowCounts}: the
	 * transaction wrote it, counting a table whose writes all cancelled out.
	 */
	hasChangeLogEntry(baseTable: string): boolean {
		const lower = baseTable.toLowerCase();
		return this.changeLog.has(lower) || this.changeLogLayers.some(layer => layer.has(lower));
	}

	/** Gather all changed PK tuples for a base table across layers (back-compat). */
	getChangedKeyTuples(base: string): SqlValue[][] {
		const lower = base.toLowerCase();
		const tuples: SqlValue[][] = [];
		const seen = new Set<string>();
		const collect = (m: ChangeLogLayer): void => {
			const rowMap = m.get(lower);
			if (!rowMap) return;
			for (const pkKey of rowMap.keys()) {
				if (seen.has(pkKey)) continue;
				seen.add(pkKey);
				tuples.push(decodeKeyTuple(pkKey));
			}
		};
		collect(this.changeLog);
		for (const layer of this.changeLogLayers) collect(layer);
		return tuples;
	}

	/**
	 * Every changed row of the transaction. `schemaEvents` are its schema events so far,
	 * which name the renames the log's table keys have not followed.
	 */
	private getChangedRows(schemaEvents: readonly DatabaseSchemaChangeEvent[]): ChangedRow[] {
		const rows: ChangedRow[] = [];
		for (const [tableKey, records] of this.netChanges()) {
			if (records.size === 0) continue;
			for (const table of this.tablesUnderKey(tableKey, schemaEvents)) {
				for (const [pkKey, record] of records) {
					rows.push({
						schemaName: table.schemaName,
						tableName: table.name,
						key: decodeKeyTuple(pkKey),
						type: record.op,
						remote: record.remote,
					});
				}
			}
		}
		return rows;
	}

	/** The change log with its open savepoint layers merged in. Leaves both as they are. */
	private netChanges(): ChangeLogLayer {
		if (this.changeLogLayers.length === 0) return this.changeLog;
		const net: ChangeLogLayer = new Map();
		for (const layer of [this.changeLog, ...this.changeLogLayers]) {
			for (const [table, rowMap] of layer) {
				for (const [pkKey, record] of rowMap) this.mergeRecordInto(net, table, pkKey, { ...record });
			}
		}
		return net;
	}

	/**
	 * The existing tables the rows logged under `tableKey` can belong to: the one with that
	 * name, and the one a rename in this transaction took it to. Both exist when a new table
	 * took the old name, and the log cannot tell their rows apart.
	 */
	private tablesUnderKey(tableKey: string, schemaEvents: readonly DatabaseSchemaChangeEvent[]): TableSchema[] {
		const keys = new Set([tableKey]);
		for (const event of schemaEvents) {
			if (event.oldObjectName === undefined) continue;
			if (keys.has(`${event.schemaName}.${event.oldObjectName}`.toLowerCase())) {
				keys.add(`${event.schemaName}.${event.objectName}`.toLowerCase());
			}
		}
		return [...keys].flatMap(key => this.ctx.findTableByKey(key) ?? []);
	}

	/** Records that the open transaction renamed a table. The change log keeps the old name. */
	noteTableRename(schemaName: string, oldName: string, newName: string): void {
		if (!this.inTransaction) return;
		this.tableRenames.push({
			from: `${schemaName}.${oldName}`.toLowerCase(),
			to: `${schemaName}.${newName}`.toLowerCase(),
		});
	}

	/**
	 * The keys the log can hold rows of the table now named `tableKey` under: that name, and
	 * those it had before renames in this transaction.
	 */
	changeLogKeysOf(tableKey: string): string[] {
		const keys = new Set([tableKey]);
		for (const { from, to } of [...this.tableRenames].reverse()) {
			if (keys.has(to)) keys.add(from);
		}
		return [...keys];
	}

	/**
	 * Return the de-duplicated set of value tuples for the requested columns,
	 * across all layers and ops. For UPDATE, yields both OLD and NEW
	 * projections when any captured column changed value. The supplied
	 * `columnIndices` must be a subset of the registered captureSpec columns
	 * (or PK columns) — values for non-captured columns are not retained.
	 *
	 * Column indices are positions in the base table's column space; this
	 * function translates them into positions inside the cached projection
	 * tuple using the per-base capture column layout (PK first, then extras
	 * in insertion order). To avoid recomputing that layout on each call, the
	 * caller passes the columns it wants and we resolve via the table demand.
	 */
	getChangedTuples(base: string, columnIndices: readonly number[], pkIndices: readonly number[]): SqlValue[][] {
		const lower = base.toLowerCase();
		const projectionCols = this.captureColumnsFor(lower, pkIndices);
		const indexByTableCol = new Map<number, number>();
		for (let i = 0; i < projectionCols.length; i++) {
			indexByTableCol.set(projectionCols[i], i);
		}
		// Verify every requested column is captured; if not, the caller didn't
		// register the right spec.
		const projectionIndices: number[] = [];
		for (const c of columnIndices) {
			const idx = indexByTableCol.get(c);
			if (idx === undefined) {
				throw new QuereusError(
					`getChangedTuples: column ${c} on ${base} was not registered for capture`,
					StatusCode.INTERNAL,
				);
			}
			projectionIndices.push(idx);
		}

		const out: SqlValue[][] = [];
		const seen = new Set<string>();
		const emit = (projection: readonly SqlValue[] | undefined): void => {
			if (!projection) return;
			const tuple: SqlValue[] = [];
			for (const i of projectionIndices) tuple.push(projection[i] as SqlValue);
			// Encode-only (never decoded here) — the type-faithful codec also
			// avoids the bigint `JSON.stringify` crash on a captured column value.
			const tkey = encodeKeyTuple(tuple);
			if (seen.has(tkey)) return;
			seen.add(tkey);
			out.push(tuple);
		};
		const collect = (m: ChangeLogLayer): void => {
			const rowMap = m.get(lower);
			if (!rowMap) return;
			for (const rec of rowMap.values()) {
				if (rec.op === 'insert') {
					emit(rec.newProjection);
				} else if (rec.op === 'delete') {
					emit(rec.oldProjection);
				} else {
					// UPDATE: emit OLD and NEW so group-membership transitions are visible.
					emit(rec.oldProjection);
					emit(rec.newProjection);
				}
			}
		};
		collect(this.changeLog);
		for (const layer of this.changeLogLayers) collect(layer);
		return out;
	}

	/** Clear all change tracking */
	clearChangeLog(): void {
		this.changeLog.clear();
		this.changeLogLayers = [];
		this.savepointStack = [];
		this.ctx.getDeferredConstraints().clear();
		// The savepoint stack is gone, so the undo layers collapse with it; the actions
		// stay — the work they compensate is still part of the open transaction.
		this.undoLayers = [this.undoLayers.flat()];
	}

	// ============================================================================
	// Savepoint Management
	// ============================================================================

	/**
	 * Creates a named savepoint, pushing it onto the stack.
	 * Returns the depth index for use by connections.
	 */
	createSavepoint(name: string): number {
		const depth = this.savepointStack.length;
		this.savepointStack.push(name);
		this.beginSavepointLayer();
		return depth;
	}

	/**
	 * Finds a savepoint by name, returning its stack index.
	 * Throws if the savepoint does not exist.
	 */
	findSavepoint(name: string): number {
		// Search from top of stack to find the most recent savepoint with this name
		for (let i = this.savepointStack.length - 1; i >= 0; i--) {
			if (this.savepointStack[i] === name) return i;
		}
		throw new QuereusError(`No such savepoint: ${name}`, StatusCode.ERROR);
	}

	/**
	 * Releases a named savepoint, merging its layer (and any above it) into the parent.
	 * Per SQL semantics, RELEASE removes the named savepoint and all savepoints
	 * created after it.
	 * Returns the target depth index for connection coordination.
	 *
	 * Each name goes with its layer, so when a merge throws the savepoints already released
	 * stay released and {@link getActiveSavepointDepth} still counts the layers that are left.
	 */
	releaseSavepoint(name: string): number {
		const index = this.findSavepoint(name);
		while (this.savepointStack.length > index) {
			this.releaseSavepointLayer();
			this.savepointStack.pop();
		}
		return index;
	}

	/**
	 * Rolls back to a named savepoint, discarding all layers above it.
	 * Per SQL standard, the savepoint itself is preserved (not consumed) —
	 * it can be rolled back to again or released later.
	 * A fresh layer is created for the preserved savepoint.
	 * Returns the target depth index for connection coordination.
	 */
	rollbackToSavepoint(name: string): number {
		const index = this.findSavepoint(name);
		const layersAbove = this.savepointStack.length - index - 1;

		// Rollback layers above the target savepoint
		for (let i = 0; i < layersAbove; i++) {
			this.rollbackSavepointLayer();
		}
		// Rollback the target savepoint's own layer
		this.rollbackSavepointLayer();
		// Remove savepoints above the target from the name stack
		this.savepointStack.length = index + 1;

		// Re-create a fresh layer for the preserved savepoint
		this.beginSavepointLayer();

		this.notifyRolledBack();
		return index;
	}

	// ============================================================================
	// Savepoint Layer Management (internal)
	// ============================================================================

	/** Begin a new savepoint layer for change tracking */
	private beginSavepointLayer(): void {
		this.changeLogLayers.push(new Map());
		this.undoLayers.push([]);
		this.ctx.getDeferredConstraints().beginLayer();
		this.ctx.getEventEmitter().beginSavepointLayer();
	}

	/** Rollback the current savepoint layer */
	private rollbackSavepointLayer(): void {
		this.changeLogLayers.pop();
		if (this.undoLayers.length > 1) this.runUndoActions(this.undoLayers.pop()!);
		this.ctx.getDeferredConstraints().rollbackLayer();
		this.ctx.getEventEmitter().rollbackSavepointLayer();
	}

	/**
	 * Release the current savepoint layer of each kind, merging it into its parent.
	 *
	 * The change-log merge is the one step that can throw, so it runs while every layer is
	 * still in place. The caller answers a failed release with a rollback to the savepoint,
	 * which takes one layer of each kind; a layer already gone by then would make it take
	 * the enclosing savepoint's instead.
	 */
	private releaseSavepointLayer(): void {
		const depth = this.changeLogLayers.length;
		if (depth === 0) return;

		const target = depth > 1 ? this.changeLogLayers[depth - 2] : this.changeLog;
		this.mergeLayerInto(target, this.changeLogLayers[depth - 1]);
		this.changeLogLayers.pop();

		if (this.undoLayers.length > 1) {
			const released = this.undoLayers.pop()!;
			appendAll(this.undoLayers[this.undoLayers.length - 1], released);
		}

		this.ctx.getDeferredConstraints().releaseLayer();
		this.ctx.getEventEmitter().releaseSavepointLayer();
	}
}
