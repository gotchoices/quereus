/**
 * Database.watch infrastructure — registration, post-commit firing,
 * schema-change invalidation, and txn-id minting.
 *
 * Watchers are the second consumer of `DeltaExecutor`. Unlike assertions,
 * they run **after** commit (the change log is still alive, the
 * connections have all committed), and handler errors are logged but
 * never roll the commit back.
 *
 * The commit calls each handler but does not wait for a promise it returns. The
 * promise goes to `WatcherManagerContext.deferWatchHandler`, and the statement
 * that committed waits for it after releasing the execution mutex, so a handler
 * can await a statement on the same database. See `docs/change-scope.md`
 * § Handler ordering.
 */

import { createLogger } from '../common/logger.js';
import { QuereusError } from '../common/errors.js';
import { StatusCode, type SqlValue } from '../common/types.js';
import {
	DeltaExecutor,
	subscriptionFromChangeScope,
	type DeltaExecutorContext,
	type SubscriptionFromChangeScopeContext,
	type ChangeScopeTableInfo,
	type DeltaSubscription,
	type DeltaApplyInput,
} from '../runtime/delta-executor.js';
import type {
	ChangeScope,
	QualifiedName,
	Subscription,
	WatchHandler,
} from '../planner/analysis/change-scope.js';
import type { Database } from './database.js';
import type { SchemaChangeEvent } from '../schema/change-events.js';
import { baseKeyIsInSchema, splitBaseKey } from '../util/qualified-name.js';
import { catalogRowCount } from '../planner/stats/table-cardinality.js';
import { isBodyIrrelevantTableChange } from '../runtime/emit/materialized-view-helpers.js';
import type { TableSchema } from '../schema/table.js';
import { columnNeverNullOnRead } from '../vtab/capabilities.js';

const log = createLogger('core:watchers');
const warnLog = log.extend('warn');

/**
 * Database internals the watcher manager needs. Mirrors
 * `AssertionEvaluatorContext` — keeps the manager testable without the
 * full `Database`.
 */
export interface WatcherManagerContext {
	readonly schemaManager: Database['schemaManager'];
	readonly optimizer: Database['optimizer'];

	getChangedBaseTables(): Set<string>;
	getChangedTuples(base: string, columnIndices: readonly number[], pkIndices: readonly number[]): SqlValue[][];
	registerCaptureSpec(baseTable: string, spec: { extraColumns: ReadonlySet<number> }): () => void;
	_findTable(tableName: string, schemaName?: string): ReturnType<Database['_findTable']>;
	/** Hands over an asynchronous handler's promise for the statement that committed
	 *  to wait on after it releases the execution mutex. The promise never rejects. */
	deferWatchHandler(settled: Promise<void>): void;
}

interface ActiveSubscription {
	readonly id: string;
	/** Tables this subscription watches (lowercased `schema.table`). */
	readonly tables: ReadonlySet<string>;
	/** The underlying kernel subscription. Retained so external-change
	 *  invalidation can read its relations and synthesize a global fire,
	 *  bypassing the commit change-log dependency. */
	readonly delta: DeltaSubscription;
	/** Fires the handler and returns its promise, if it returned one. */
	readonly fire: (input: DeltaApplyInput) => Promise<void> | undefined;
	/** Removes the subscription from the kernel. */
	disposeFromExecutor(): void;
	/** Disposes capture-spec demand registered for this subscription. */
	captureDisposers: Array<() => void>;
	/** Marks the subscription disposed so further `unsubscribe()` calls are no-ops. */
	disposed: boolean;
}

/**
 * Manages all `Database.watch` subscriptions for a single `Database`.
 */
export class WatcherManager {
	private readonly executor: DeltaExecutor;
	private readonly active = new Map<string, ActiveSubscription>();
	private nextTxnIdCounter = 0;
	private currentTxnId = '';
	private unsubscribeSchemaChanges: (() => void) | null = null;

	constructor(private readonly ctx: WatcherManagerContext) {
		const executorCtx: DeltaExecutorContext = {
			getChangedBaseTables: () => ctx.getChangedBaseTables(),
			getChangedTuples: (base, cols, pk) => ctx.getChangedTuples(base, cols, pk),
			getRowCount: (base) => {
				const [schemaName, tableName] = splitBaseKey(base);
				const table = ctx._findTable(tableName, schemaName);
				return table ? catalogRowCount(table) : undefined;
			},
			deltaPerRowFallbackRatio: ctx.optimizer.tuning.deltaPerRowFallbackRatio,
		};
		this.executor = new DeltaExecutor(executorCtx);
		this.subscribeToSchemaChanges();
	}

	private subscribeToSchemaChanges(): void {
		const notifier = this.ctx.schemaManager.getChangeNotifier();
		this.unsubscribeSchemaChanges = notifier.addListener((event: SchemaChangeEvent) => {
			if (event.type === 'table_removed') {
				this.invalidateForTable(baseKey(event.schemaName, event.objectName));
			} else if (event.type === 'table_modified') {
				if (scopesSurviveTableChange(event.oldObject, event.newObject)) return;
				this.invalidateForTable(baseKey(event.schemaName, event.objectName));
				// A rename is announced under the new name, but the subscriptions hold the old one.
				// On any other change this is the same key and finds nothing left.
				this.invalidateForTable(baseKey(event.oldObject.schemaName, event.oldObject.name));
			} else if (event.type === 'schema_removed') {
				// Removing a schema fires no per-table event, and `ActiveSubscription.tables`
				// holds plain `schema.table` strings with no identity guard — so without this
				// arm a subscription outlives its table and fires for the same-named table of
				// a schema re-added under that name.
				this.invalidateForSchema(event.schemaName);
			}
		});
	}

	/**
	 * Register a watcher. Validates the scope synchronously, registers
	 * capture demand, and produces a `Subscription` handle whose
	 * `unsubscribe()` releases all resources.
	 */
	watch(scope: ChangeScope, handler: WatchHandler): Subscription {
		if (scope.unboundParameters.length > 0) {
			throw new QuereusError(
				`watch: scope has unbound parameters [${scope.unboundParameters.join(', ')}]; call bindParameters(scope, params) first`,
				StatusCode.MISUSE,
			);
		}

		const id = mintSubscriptionId(scope, this.nextNonce());
		const tables = new Set<string>();
		for (const w of scope.watches) {
			tables.add(`${w.table.schema}.${w.table.table}`.toLowerCase());
		}

		const helperCtx: SubscriptionFromChangeScopeContext = {
			resolveTable: (qname: QualifiedName): ChangeScopeTableInfo | undefined => {
				const table = this.ctx._findTable(qname.table, qname.schema);
				if (!table) return undefined;
				return {
					columnIndexMap: table.columnIndexMap,
					pkIndices: table.primaryKeyDefinition.map(d => d.index),
				};
			},
			registerCaptureSpec: (base, spec) => this.ctx.registerCaptureSpec(base, spec),
			getCurrentTxnId: () => this.currentTxnId,
			deferHandler: settled => this.ctx.deferWatchHandler(settled),
		};

		const { subscription, fire, captureDisposers } = subscriptionFromChangeScope(scope, handler, id, helperCtx);
		const disposeFromExecutor = this.executor.register(subscription);

		const entry: ActiveSubscription = {
			id,
			tables,
			delta: subscription,
			fire,
			disposeFromExecutor,
			captureDisposers,
			disposed: false,
		};
		this.active.set(id, entry);

		const isDead = scope.watches.length === 0
			&& scope.nonDeterministicSources.length === 0;
		if (isDead) {
			warnLog('Registered dead subscription %s (no watches and no non-deterministic sources)', id);
		}

		return {
			id,
			unsubscribe: () => this.disposeActive(entry),
		};
	}

	/** Fire all subscriptions impacted by the current commit. Errors from
	 *  any single subscription's apply are logged and swallowed. Resolves once
	 *  every handler has been called, without waiting for the promises they return.
	 *
	 *  Must be called by the TransactionManager after a successful commit
	 *  but before the change log is cleared. */
	async runPostCommit(): Promise<void> {
		if (this.active.size === 0) return;
		this.currentTxnId = this.mintTxnId();
		try {
			await this.executor.runAll();
		} catch (err) {
			// subscriptionFromChangeScope swallows handler errors; this catch
			// is defensive — if the kernel itself throws (e.g. a missing PK
			// triggers a fallback log), don't propagate into the commit path.
			log('Post-commit watcher run threw: %O', err);
		} finally {
			this.currentTxnId = '';
		}
	}

	/**
	 * Fire every active subscription whose scope includes `fqName` (lowercased
	 * `schema.table`), treating the whole table as changed, WITHOUT a local
	 * commit. For hosts whose tables are backed by an external/replicated store
	 * (e.g. the optimystic vtab) that learns of remote writes out-of-band.
	 *
	 * Coarse by design: for each matching subscription, every relation that maps
	 * to `fqName` is flagged for global re-evaluation with empty per-relation
	 * tuples, reusing the same `apply` logic the post-commit path drives. A
	 * `full` watch fires with empty hits; a `rows`/`rowsByGroup` watch surfaces
	 * all its registered literal values as possibly-changed; `groups` fires with
	 * empty hits. No-op when no subscription matches. Per-subscription errors are
	 * logged and swallowed — same contract as {@link runPostCommit}. Takes no
	 * execution mutex, so unlike a commit it waits for each handler in turn.
	 */
	async notifyExternalTableChange(fqName: string): Promise<void> {
		if (this.active.size === 0) return;

		// Snapshot the matching subscriptions before firing: a handler that
		// (un)subscribes a peer must not perturb this pass.
		const matching = this.subscriptionsForTable(fqName);
		if (matching.length === 0) return;

		const txnId = this.mintTxnId();
		for (const entry of matching) {
			if (entry.disposed) continue;

			const globalRelations = new Set<string>();
			for (const [relKey, base] of entry.delta.relationToBase) {
				if (base === fqName) globalRelations.add(relKey);
			}
			if (globalRelations.size === 0) continue;

			const input: DeltaApplyInput = {
				perRelationTuples: new Map(),
				globalRelations,
			};
			try {
				await this.fireWithTxnId(entry, input, txnId);
			} catch (err) {
				// Mirror runPostCommit: a single subscription's apply must never
				// reject into the external caller.
				log('External-change apply for %s threw: %O', entry.id, err);
			}
		}
	}

	/**
	 * Fires one subscription under `txnId`, restoring the current id before returning.
	 * This pass holds no mutex, so a commit can run between its handlers, including
	 * one a handler awaits. Keeping the id set only for the synchronous call means
	 * neither pass can overwrite the id the other one reads.
	 */
	private fireWithTxnId(entry: ActiveSubscription, input: DeltaApplyInput, txnId: string): Promise<void> | undefined {
		const prior = this.currentTxnId;
		this.currentTxnId = txnId;
		try {
			return entry.fire(input);
		} finally {
			this.currentTxnId = prior;
		}
	}

	dispose(): void {
		if (this.unsubscribeSchemaChanges) {
			this.unsubscribeSchemaChanges();
			this.unsubscribeSchemaChanges = null;
		}
		for (const entry of [...this.active.values()]) {
			this.disposeActive(entry);
		}
		this.executor.disposeAll();
	}

	private disposeActive(entry: ActiveSubscription): void {
		if (entry.disposed) return;
		entry.disposed = true;
		this.active.delete(entry.id);
		entry.disposeFromExecutor();
		for (const d of entry.captureDisposers) {
			try { d(); } catch (err) { log('Capture-spec disposer for %s threw: %O', entry.id, err); }
		}
		entry.captureDisposers.length = 0;
	}

	/** Snapshot of every active subscription whose scope includes `fqName`
	 *  (lowercased `schema.table`). Snapshotting decouples the caller's
	 *  iteration from mutations a handler/disposer may make to `active`. */
	private subscriptionsForTable(fqName: string): ActiveSubscription[] {
		const out: ActiveSubscription[] = [];
		for (const entry of this.active.values()) {
			if (entry.tables.has(fqName)) out.push(entry);
		}
		return out;
	}

	private invalidateForTable(fqName: string): void {
		const toDispose = this.subscriptionsForTable(fqName);
		for (const entry of toDispose) {
			warnLog('Invalidating subscription %s due to schema change on %s', entry.id, fqName);
			this.disposeActive(entry);
		}
	}

	/** Dispose every active subscription watching a table under `schemaName`. */
	private invalidateForSchema(schemaName: string): void {
		for (const entry of [...this.active.values()]) {
			if (!watchesSchema(entry, schemaName)) continue;
			warnLog('Invalidating subscription %s due to removal of schema %s', entry.id, schemaName);
			this.disposeActive(entry);
		}
	}

	private mintTxnId(): string {
		this.nextTxnIdCounter += 1;
		return `txn:${this.nextTxnIdCounter}`;
	}

	private nextNonce(): string {
		// Plain Math.random is fine here — we only need uniqueness within a
		// process, not crypto-grade entropy.
		return Math.random().toString(36).slice(2, 10);
	}
}

/** Whether any table `entry` watches lives in `schemaName`. */
function watchesSchema(entry: ActiveSubscription, schemaName: string): boolean {
	for (const fqName of entry.tables) {
		if (baseKeyIsInSchema(fqName, schemaName)) return true;
	}
	return false;
}

/**
 * Hash a scope into a stable id. The id mixes a canonical serialization
 * of the watch shape (so two subscriptions for the same scope hash to
 * the same prefix) with a random nonce (so the id is unique per
 * registration). Format: `watch:<base32-hash>:<nonce>`.
 */
function mintSubscriptionId(scope: ChangeScope, nonce: string): string {
	const canonical = canonicalizeScope(scope);
	const hash = djb2Base32(canonical);
	return `watch:${hash}:${nonce}`;
}

function canonicalizeScope(scope: ChangeScope): string {
	const parts: string[] = [];
	for (const w of scope.watches) {
		parts.push(`${w.table.schema}.${w.table.table}`);
		parts.push(w.columns === 'all' ? '*' : [...w.columns].sort().join(','));
		parts.push(JSON.stringify(w.scope));
	}
	for (const n of scope.nonDeterministicSources) parts.push(JSON.stringify(n));
	for (const p of scope.unboundParameters) parts.push(String(p));
	return parts.join('|');
}

/** djb2 hash → 6 base32 chars. Fast, no crypto guarantees needed. */
function djb2Base32(s: string): string {
	let h = 5381;
	for (let i = 0; i < s.length; i++) {
		h = ((h << 5) + h + s.charCodeAt(i)) | 0;
	}
	const u = h >>> 0;
	const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
	let out = '';
	let n = u;
	for (let i = 0; i < 6; i++) {
		out = alphabet[n & 31] + out;
		n = n >>> 5;
	}
	return out;
}

/** The lowercased `schema.table` key subscriptions are matched by. */
function baseKey(schemaName: string, tableName: string): string {
	return `${schemaName}.${tableName}`.toLowerCase();
}

/**
 * Whether every scope computed against `oldObject` still names all the changes that can
 * alter its query's result. The columns and primary key must be the same, and no fact the
 * optimizer may have used to drop a table from the plan may be gone: a removed join
 * leaves its table out of the scope, and a subscription cannot recompute its scope.
 * A new fact can only make a scope smaller, so the wider old one stays valid.
 */
function scopesSurviveTableChange(oldObject: TableSchema, newObject: TableSchema): boolean {
	return isBodyIrrelevantTableChange(oldObject, newObject)
		&& retainsEvery(oldObject.checkConstraints, newObject.checkConstraints)
		&& retainsEvery(oldObject.foreignKeys, newObject.foreignKeys)
		&& retainsEvery(oldObject.uniqueConstraints, newObject.uniqueConstraints)
		&& oldObject.columns.every((_column, i) =>
			!columnNeverNullOnRead(oldObject, i) || columnNeverNullOnRead(newObject, i));
}

/** Whether each old constraint is still present, by identity: a replaced one may assert less. */
function retainsEvery<T>(before: readonly T[] | undefined, after: readonly T[] | undefined): boolean {
	return (before ?? []).every(item => after?.includes(item) === true);
}
