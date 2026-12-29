import type { Database, VirtualTableModule, BaseModuleConfig, TableSchema, TableIndexSchema as IndexSchema, ModuleCapabilities, VirtualTable, BestAccessPlanRequest, BestAccessPlanResult, SchemaChangeInfo, TagChangeInfo, Row, Schema, MappingAdvertisement, LensDeploymentSnapshot, VtabConcurrencyMode, VirtualTableConnection, BackingHost, ContentStore, EffectiveRowSource, IssuerRowSources, DatabaseInternal, CatalogObjectKind, ViewSchema, ModuleRowCount, ModuleCostProfile, RestorableRowStates } from '@quereus/quereus';
import { describeAlterColumn, rolledBackRowsWouldViolate, MemoryTableModule, PhysicalType, QuereusError, StatusCode } from '@quereus/quereus';
import type { ConnectionOverlayState, IsolationModuleConfig, Predicate, UnderlyingTableState } from './isolation-types.js';
import { IsolatedTable } from './isolated-table.js';
import { applyOverlayToUnderlying } from './flush.js';
import { changedColumnsIndex, collectEntriesFromRows, collectOverlayEntries, iterateEffectiveRows, makePkKeySerializer, resolveTombstoneIndex, type OverlayEntry } from './overlay-rows.js';
import { makeFullScanFilterInfo } from './filter-info.js';
import { invalidateOverlayKeyIndex } from './overlay-key-index.js';
import type { AlterMigrationHost } from './alter-migration.js';
import {
	applyPkRekeyMarkerDrops,
	assertColumnNameNotPrivate,
	buildAlterPoisonMessage,
	deriveAlterMigrationPlan,
	migrateOverlayForward,
	planPkRekeyMarkerDrops,
	reinsertPkRekeyMarkers,
	validateOverlayMigration,
} from './alter-migration.js';

/** One overlay of a database, as a flush sees it. */
interface OverlayToFlush {
	key: string;
	state: ConnectionOverlayState;
	/** Absent only for an overlay with nothing staged. */
	underlyingTable: VirtualTable | undefined;
}

let overlayIdCounter = 0;

/**
 * Generates a unique overlay ID for each overlay table instance.
 * Used to avoid name conflicts when multiple overlays exist.
 */
export function generateOverlayId(): number {
	return ++overlayIdCounter;
}

/**
 * Concurrency-mode strength ranking: weakest → strongest.
 * `'serial'` (0) tolerates the least; `'fully-reentrant'` (2) the most.
 * Used by {@link weakerMode} / {@link clampToReentrantReads} to compute the
 * mode `IsolationModule` forwards (see `IsolationModule.concurrencyMode`).
 */
const MODE_RANK: Record<VtabConcurrencyMode, number> = {
	serial: 0,
	'reentrant-reads': 1,
	'fully-reentrant': 2,
};

/**
 * Returns the weaker (lower-rank) of two concurrency modes. A merged read
 * through `IsolationModule` touches BOTH the underlying and the overlay table,
 * so it is only as concurrency-safe as the weaker of the two.
 */
export function weakerMode(a: VtabConcurrencyMode, b: VtabConcurrencyMode): VtabConcurrencyMode {
	return MODE_RANK[a] <= MODE_RANK[b] ? a : b;
}

/**
 * Caps a mode at `'reentrant-reads'`. `IsolationModule`'s own write path
 * (`IsolatedTable.update` → `ensureOverlay`, `setHasChanges`, the multi-step
 * merged-conflict checks, the savepoint sets) mutates shared per-connection
 * state non-atomically, so the wrapper is never `'fully-reentrant'` no matter
 * how reentrant the underlying/overlay are. This is the single place that
 * invariant is enforced.
 */
export function clampToReentrantReads(mode: VtabConcurrencyMode): VtabConcurrencyMode {
	return MODE_RANK[mode] > MODE_RANK['reentrant-reads'] ? 'reentrant-reads' : mode;
}

/**
 * A module wrapper that adds transaction isolation to any underlying module.
 *
 * The isolation layer intercepts reads and writes:
 * - Writes go to an overlay table (uncommitted changes, per-connection)
 * - Reads merge overlay with underlying data
 * - Commit flushes overlay to underlying
 * - Rollback discards overlay
 *
 * Architecture:
 * - Underlying tables are shared across all connections (one per table)
 * - Overlay tables are per-connection per-table (created lazily on first write)
 * - Each IsolatedTable instance looks up its overlay from connection-scoped storage
 *
 * This provides ACID semantics including:
 * - Read-your-own-writes within a transaction
 * - Read-committed reads of shared state (the underlying table is live and shared
 *   across connections — this is NOT snapshot isolation; another connection's commit
 *   can become visible mid-transaction, and there is no write-write conflict
 *   detection). A stable snapshot, if needed, is the underlying module's job.
 * - Savepoint support via overlay module's transaction support
 */
/**
 * The statement a row-validating ALTER arm would name in its `BUSY` refusal
 * (`rolledBackRowsWouldViolate`), or undefined for an arm that judges no rows and so needs no
 * rollback states. Gates the one refusal {@link IsolationModule.effectiveRowsFor} raises itself.
 */
function describeRowValidatingAlter(change: SchemaChangeInfo): string | undefined {
	if (change.type === 'addConstraint') {
		// A restored constraint is not judged, so no rollback state can refuse it.
		if (change.restoring) return undefined;
		const constraint = change.constraint;
		return constraint.type === 'unique' ? `add ${constraint.name ? `constraint ${constraint.name} ` : ''}unique` : undefined;
	}
	if (change.type !== 'alterColumn') return undefined;
	const judgesRows = change.setCollation !== undefined || change.setDataType !== undefined || change.setNotNull === true;
	return judgesRows ? describeAlterColumn(change) : undefined;
}

export class IsolationModule implements VirtualTableModule<IsolatedTable, BaseModuleConfig>, AlterMigrationHost {
	readonly underlying: VirtualTableModule<any, any>;
	readonly overlayModule: VirtualTableModule<any, any>;
	readonly tombstoneColumn: string;
	/** Name of the overlay column that lists the columns a staged row changed. */
	readonly changedColumnsColumn: string;

	/** Underlying table state per table, keyed by "schemaName.tableName" */
	private readonly underlyingTables = new Map<string, UnderlyingTableState>();

	/**
	 * Per-connection overlay states, keyed by "connectionId:schemaName.tableName".
	 * The connectionId is derived from the database's transaction context.
	 */
	private readonly connectionOverlays = new Map<string, ConnectionOverlayState>();

	/**
	 * Tracks savepoint depths that were created before the overlay existed, per
	 * connection+table.  Keyed identically to connectionOverlays.
	 * When the overlay is created lazily after some savepoints already exist,
	 * its MemoryVirtualTableConnection stack needs to be padded so that
	 * rollbackToSavepoint(depth) looks up the correct stack index.
	 */
	private readonly preOverlaySavepoints = new Map<string, Set<number>>();

	/**
	 * Deletion markers {@link alterTableAndOverlays} has taken out of the issuer's overlay for a
	 * primary-key re-key that has not landed. Until it does, the deletions they stand for exist
	 * nowhere else, so whoever needs the overlay whole puts them back
	 * ({@link restoreWithheldMarkers}).
	 */
	private readonly withheldMarkers = new WeakMap<ConnectionOverlayState, readonly Row[]>();

	/**
	 * In-flight covering-connection builds, keyed identically to
	 * {@link connectionOverlays} (`<dbId>:<schema>.<table>` via
	 * {@link makeConnectionOverlayKey}). Connection registration is a
	 * per-connection (per-db+table) invariant, not a per-wrapper one, so the memo
	 * lives here — at the layer that spans every `IsolatedTable` wrapper for one
	 * (db, table) — rather than on the wrapper instance.
	 *
	 * `IsolatedTable.ensureConnection()` `await`s the overlay `createConnection()`
	 * / the database `registerConnection()` between its covering-reuse lookup and
	 * the `registeredConnection` set. This module forwards `'reentrant-reads'` (see
	 * {@link concurrencyMode}), so the runtime may drive two concurrent
	 * merged-overlay scans of one table — and it connects a FRESH `IsolatedTable`
	 * per scan (see {@link connect}), so the two scans land on DISTINCT wrapper
	 * instances. A per-wrapper memo cannot coalesce them: both see
	 * `registeredConnection === null`, both miss the existing-covering lookup, both
	 * `registerConnection` — double-registering, which makes
	 * `DeferredConstraintQueue.findConnection()` throw on multiple covering
	 * candidates. Keying the memo per (db, table) coalesces across wrappers: the
	 * first scan to enter creates the build promise; concurrent peers `await` it
	 * and resolve to the SAME covering connection. Typed in
	 * `VirtualTableConnection` terms (not `IsolatedConnection`) to keep this module
	 * free of an `isolated-connection` import; the resolved value is an
	 * `IsolatedConnection`. Mirrors `LaminaTable.connectionInFlight`.
	 */
	private readonly connectionInFlight = new Map<string, Promise<VirtualTableConnection>>();

	/**
	 * Backing-host capability forward (engine `vtab/backing-host.ts`) — assigned in
	 * the constructor ONLY when the underlying module implements it, so method
	 * PRESENCE mirrors the underlying (presence IS the capability; a wrapper around
	 * a capability-less module must not advertise it). A straight delegate is
	 * correct: every backing write is privileged (`applyMaintenance` /
	 * `replaceContents` bypass user DML entirely), so the per-connection overlay
	 * never holds backing rows and the underlying host's pending state is the only
	 * state there is. Mid-transaction `select`s of the MV reach that pending state
	 * through the merged read (empty overlay → underlying reads-own-writes), and at
	 * commit/rollback the backing's IsolatedConnection flushes a no-op empty overlay
	 * while the host's own connection commits/rolls back the underlying pending —
	 * disjoint state, so ordering between the two is immaterial.
	 */
	getBackingHost?: (db: Database, schemaName: string, tableName: string) => BackingHost | undefined;

	/**
	 * Materialized-view backing-create capability forward
	 * (`SchemaManager.createBackingTable` prefers `createBacking?() ?? create()`)
	 * — assigned in the constructor ONLY when the underlying module implements it,
	 * so method PRESENCE mirrors the underlying, exactly like {@link getBackingHost}.
	 * The two MUST be forwarded together: this forward routes the MV backing into
	 * the underlying's durable store via its `createBacking`, so the subsequent
	 * (forwarded) {@link getBackingHost} resolves a real host. Without it, the
	 * wrapper would have no `createBacking`, `createBackingTable` would fall back to
	 * the wrapper's generic {@link create} (an ordinary underlying table), and the
	 * forwarded `getBackingHost` would find no durable host for it. The body mirrors
	 * {@link create} — wrap the underlying table in an `IsolatedTable` and record
	 * underlying state — but builds the underlying via `createBacking`. Backing
	 * writes are privileged and bypass the per-connection overlay (see
	 * {@link getBackingHost}), so the empty-overlay wrapper is correct here too.
	 */
	createBacking?: (db: Database, tableSchema: TableSchema) => Promise<IsolatedTable>;

	/** Attach-lifecycle seam forwards — assigned only when the underlying implements them,
	 *  mirroring presence so the wrapper advertises each capability iff the underlying does.
	 *  Backing writes bypass the per-connection overlay (see {@link getBackingHost}), so
	 *  these are straight delegates with no overlay bookkeeping. */
	ensureBackingForAttach?: (db: Database, schemaName: string, tableName: string, backingSchema: TableSchema) => Promise<void>;
	retireBackingForAttach?: (db: Database, schemaName: string, tableName: string, plainSchema: TableSchema) => Promise<void>;
	discardBackingForAttach?: (db: Database, schemaName: string, tableName: string) => Promise<void>;

	/**
	 * Create-time schema-normalization forward
	 * (see {@link VirtualTableModule.normalizeCreateSchema}) — assigned only when the
	 * underlying implements it, mirroring presence like the seams above. MUST be
	 * forwarded: the wrapper's {@link create} delegates to the underlying's `create`,
	 * which applies the rewrite, so a wrapper that did NOT advertise the hook would
	 * make the engine's "what would this schema become?" probe answer `verbatim` while
	 * the actual create still rewrote — the exact asymmetry the hook exists to close
	 * (a materialized view over a store-hosted backing would refill on every reopen).
	 * Pure schema→schema, no overlay bookkeeping.
	 */
	normalizeCreateSchema?: (tableSchema: TableSchema) => TableSchema;

	/**
	 * Planner row-count forward (see {@link VirtualTableModule.getRowCount}) — assigned only
	 * when the underlying implements it, mirroring presence like the seams above. A plain
	 * delegate: this connection's overlay rows (uncommitted inserts and tombstones) are not
	 * netted in, because that would need a scan and the count is only a hint. It still
	 * reports the underlying's `exact` flag — exact for what the underlying holds.
	 */
	getRowCount?: (db: Database, table: TableSchema) => ModuleRowCount | undefined;

	/**
	 * Tag-edit forward (see {@link VirtualTableModule.alterTags}) — assigned only when the
	 * underlying implements it, so a wrapped store or memory underlying keeps the engine's
	 * catalog-only path. A tag edit moves no row and changes no layout, so no overlay is
	 * touched, migrated or poisoned; only the cached underlying instance's schema snapshot
	 * is refreshed, as {@link alterTable} does.
	 */
	alterTags?: (db: Database, schemaName: string, tableName: string, change: TagChangeInfo) => Promise<TableSchema>;

	constructor(config: IsolationModuleConfig) {
		this.underlying = config.underlying;
		this.overlayModule = config.overlay ?? new MemoryTableModule();
		this.tombstoneColumn = config.tombstoneColumn ?? '_tombstone';
		this.changedColumnsColumn = `${this.tombstoneColumn}_changed_columns`;
		this.underlying.beforeEarlyCommit = db => this.applyOverlaysForEarlyCommit(db);

		const underlyingGetBackingHost = this.underlying.getBackingHost;
		if (underlyingGetBackingHost) {
			this.getBackingHost = (db, schemaName, tableName) =>
				underlyingGetBackingHost.call(this.underlying, db, schemaName, tableName);
		}

		const underlyingNormalize = this.underlying.normalizeCreateSchema;
		if (underlyingNormalize) {
			this.normalizeCreateSchema = (tableSchema) => underlyingNormalize.call(this.underlying, tableSchema);
		}

		const underlyingGetRowCount = this.underlying.getRowCount;
		if (underlyingGetRowCount) {
			this.getRowCount = (db, table) => underlyingGetRowCount.call(this.underlying, db, table);
		}

		const underlyingAlterTags = this.underlying.alterTags;
		if (underlyingAlterTags) {
			this.alterTags = async (db, schemaName, tableName, change) => {
				const updated = await underlyingAlterTags.call(this.underlying, db, schemaName, tableName, change);
				const underlyingState = this.getUnderlyingState(schemaName, tableName);
				if (underlyingState) underlyingState.underlyingTable.tableSchema = updated;
				return updated;
			};
		}

		const underlyingCreateBacking = this.underlying.createBacking;
		if (underlyingCreateBacking) {
			this.createBacking = async (db, tableSchema) => {
				const underlyingTable = await underlyingCreateBacking.call(this.underlying, db, tableSchema);
				const state: UnderlyingTableState = { underlyingTable };
				this.setUnderlyingState(tableSchema.schemaName, tableSchema.name, state);
				return new IsolatedTable(db, this, tableSchema.schemaName, tableSchema.name, underlyingTable);
			};
		}

		// The attach seams swap the underlying storage flavor in place (ordinary ⇄
		// durable backing) the way `set/drop maintained` does. `connect()` memoizes
		// the underlying VirtualTable per (schema,table) in `underlyingTables` and
		// re-serves the cached handle, so a bare forward would keep serving the
		// PRE-transition table after the swap (stale rows / evicted handle / stale
		// column layout). After delegating, evict the memoized state — exactly as
		// `destroy()` does — so the next `connect()` re-resolves the fresh flavor
		// from the underlying. Evict only on success: a thrown attach leaves the
		// prior flavor (and its still-valid cache) intact, and the failure-cleanup
		// path is `discardBackingForAttach`, which evicts in its own right.
		//
		// NOTE: these three seams evict `underlyingTables` without touching
		// `connectionOverlays`, unlike `destroy()`. That is safe only because writes to a
		// materialized-view backing table are privileged and bypass the overlay, so no
		// overlay is ever staged against a table that crosses a seam. If a seam ever runs
		// on a table an open transaction has staged writes for, `commitConnectionOverlays`
		// will raise its INTERNAL invariant error — give the seams the same overlay sweep
		// `destroy()` performs.
		const underlyingEnsure = this.underlying.ensureBackingForAttach;
		if (underlyingEnsure) {
			this.ensureBackingForAttach = async (db, schemaName, tableName, backingSchema) => {
				await underlyingEnsure.call(this.underlying, db, schemaName, tableName, backingSchema);
				this.removeUnderlyingState(schemaName, tableName);
			};
		}

		const underlyingRetire = this.underlying.retireBackingForAttach;
		if (underlyingRetire) {
			this.retireBackingForAttach = async (db, schemaName, tableName, plainSchema) => {
				await underlyingRetire.call(this.underlying, db, schemaName, tableName, plainSchema);
				this.removeUnderlyingState(schemaName, tableName);
			};
		}

		const underlyingDiscard = this.underlying.discardBackingForAttach;
		if (underlyingDiscard) {
			this.discardBackingForAttach = async (db, schemaName, tableName) => {
				await underlyingDiscard.call(this.underlying, db, schemaName, tableName);
				this.removeUnderlyingState(schemaName, tableName);
			};
		}

		this.wireIndexHooks();
		this.wireAlterHook();
		this.wireRenameHook();
		this.wireSchemaLifecycleForwards();
	}

	/**
	 * Mirrors the underlying's index DDL hooks (see `WRAPPER_HOOK_POLICY` in `hook-policy.ts`).
	 *
	 * Presence follows the MODULE-level hook, because that is what the engine tests
	 * (`SchemaManager.createIndex` / `.dropIndex`). The forward itself still prefers the
	 * connected table INSTANCE's own hook when there is one — that is what keeps a
	 * `MemoryTable`'s local `tableSchema` fresh — which is why the captured module-level
	 * function is threaded through rather than read back off `this.underlying` at call time.
	 * No bundled backend carries an instance-level index hook without the module-level one.
	 */
	private wireIndexHooks(): void {
		const underlyingCreateIndex = this.underlying.createIndex;
		if (underlyingCreateIndex) {
			this.createIndex = (db, schemaName, tableName, indexSchema, rows) =>
				this.invalidatingOverlayKeyIndexes(schemaName, tableName,
					() => this.createIndexAndForward(underlyingCreateIndex, db, schemaName, tableName, indexSchema, rows));
		}

		const underlyingDropIndex = this.underlying.dropIndex;
		if (underlyingDropIndex) {
			this.dropIndex = (db, schemaName, tableName, indexName) =>
				this.invalidatingOverlayKeyIndexes(schemaName, tableName,
					() => this.dropIndexAndForward(underlyingDropIndex, db, schemaName, tableName, indexName));
		}
	}

	/** Mirrors the underlying's `alterTable` (see `WRAPPER_HOOK_POLICY` in `hook-policy.ts`). */
	private wireAlterHook(): void {
		const underlyingAlterTable = this.underlying.alterTable;
		if (underlyingAlterTable) {
			this.alterTable = (db, schemaName, tableName, change, rows) =>
				this.invalidatingOverlayKeyIndexes(schemaName, tableName,
					() => this.alterTableAndOverlays(underlyingAlterTable, db, schemaName, tableName, change, rows));
		}
	}

	/**
	 * Mirrors the underlying's `renameTable` (see `WRAPPER_HOOK_POLICY` in `hook-policy.ts`).
	 * The bookkeeping the hidden route still owes is run by {@link finalizeRename}.
	 */
	private wireRenameHook(): void {
		const underlyingRenameTable = this.underlying.renameTable;
		if (underlyingRenameTable) {
			this.renameTable = (db, schemaName, oldName, newName, ddl) =>
				this.renameTableAndAdopt(underlyingRenameTable, db, schemaName, oldName, newName, ddl);
		}
	}

	/**
	 * Mirrors the schema/registration lifecycle forwards — each a straight delegate whose
	 * own doc comment says why the forward is needed and why it is overlay-free. Mirroring
	 * presence keeps the always-present set equal to the hooks the wrapper does work in.
	 */
	private wireSchemaLifecycleForwards(): void {
		const underlyingAdvertisements = this.underlying.getMappingAdvertisements;
		if (underlyingAdvertisements) {
			this.getMappingAdvertisements = (db, basisSchema) =>
				underlyingAdvertisements.call(this.underlying, db, basisSchema);
		}

		const underlyingContentStore = this.underlying.getContentStore;
		if (underlyingContentStore) {
			this.getContentStore = (db, schemaName, tableName) =>
				underlyingContentStore.call(this.underlying, db, schemaName, tableName);
		}

		const underlyingBeginBatch = this.underlying.beginSchemaBatch;
		if (underlyingBeginBatch) {
			this.beginSchemaBatch = (db, schemaName) => underlyingBeginBatch.call(this.underlying, db, schemaName);
		}

		const underlyingEndBatch = this.underlying.endSchemaBatch;
		if (underlyingEndBatch) {
			this.endSchemaBatch = (db, schemaName, error) => underlyingEndBatch.call(this.underlying, db, schemaName, error);
		}

		const underlyingNotifyLens = this.underlying.notifyLensDeployment;
		if (underlyingNotifyLens) {
			this.notifyLensDeployment = (db, logicalSchemaName, snapshot) =>
				underlyingNotifyLens.call(this.underlying, db, logicalSchemaName, snapshot);
		}

		const underlyingOnRegister = this.underlying.onRegister;
		if (underlyingOnRegister) {
			this.onRegister = (db, moduleName) => underlyingOnRegister.call(this.underlying, db, moduleName);
		}

		const underlyingAssertPersistable = this.underlying.assertCatalogObjectPersistable;
		if (underlyingAssertPersistable) {
			this.assertCatalogObjectPersistable = (db, kind, object) =>
				underlyingAssertPersistable.call(this.underlying, db, kind, object);
		}

		const underlyingWhenPersisted = this.underlying.whenSchemaPersisted;
		if (underlyingWhenPersisted) {
			this.whenSchemaPersisted = () => underlyingWhenPersisted.call(this.underlying);
		}
	}

	/**
	 * Forwards a concurrency-mode hint so a host that wraps a reentrant module
	 * in `IsolationModule` keeps the plan-level `concurrencySafe` it would get
	 * registering the underlying directly (read by
	 * `TableReferenceNode.computePhysical` via `getModuleConcurrencyMode`).
	 *
	 * Merged reads touch BOTH the underlying table and the overlay table (a
	 * `MemoryTable` by default, or a host-injected `config.overlay`), so the
	 * forwarded mode is the {@link weakerMode weaker} of the two — a serial
	 * underlying OR a serial custom overlay degrades the whole wrapper to
	 * `'serial'`. The result is then {@link clampToReentrantReads capped} at
	 * `'reentrant-reads'`: `IsolationModule`'s write path is never reentrant.
	 *
	 * A live getter (not a construction-time snapshot): the underlying's mode is
	 * a static module property today, but mirroring `costProfile` — whose value
	 * an out-of-tree module may learn lazily at connect time — keeps both
	 * forwards reading live each plan. Always returns a concrete value (never
	 * `undefined`), satisfying the optional `concurrencyMode?` under
	 * `exactOptionalPropertyTypes`.
	 */
	get concurrencyMode(): VtabConcurrencyMode {
		const underlying = this.underlying.concurrencyMode ?? 'serial';
		const overlay = this.overlayModule.concurrencyMode ?? 'serial';
		return clampToReentrantReads(weakerMode(underlying, overlay));
	}

	/**
	 * Forwards the underlying module's cost profile so a wrapped slow backend's
	 * scan node carries its latency estimate through the wrapper (read by
	 * `TableReferenceNode.computePhysical`). The overlay is an in-memory staging
	 * table with no meaningful latency, so only the underlying contributes; a
	 * nested wrapper forwards by recursion.
	 *
	 * Returns an empty profile (never `undefined`) when the underlying declares
	 * none — observably identical to omitting it, and a concrete value satisfies
	 * the optional `costProfile?` under `exactOptionalPropertyTypes`. A live
	 * getter, not a stored field: an out-of-tree module may learn its profile
	 * lazily at connect time, so a construction-time snapshot could go stale.
	 */
	get costProfile(): ModuleCostProfile {
		return this.underlying.costProfile ?? {};
	}

	/**
	 * Mirrors the underlying module's committed-snapshot promise. The wrapper adds no
	 * tearing window of its own: a `_readCommitted` connect opens a DEDICATED underlying
	 * handle (see {@link connect}) and `IsolatedTable.query`'s fast path delegates
	 * straight to it, so a committed read never runs on the writer's memoized handle and
	 * never observes the overlay flush half-applied.
	 *
	 * Stays a function of the underlying because an underlying that IGNORES
	 * `_readCommitted` (the store stack — its `connect` re-serves one cached table per
	 * key) hands back a handle indistinguishable from the writer's, and the wrapper must
	 * not claim snapshot safety it cannot deliver. Making store itself snapshot-safe is
	 * `backlog/feat-store-committed-snapshot-reads`.
	 *
	 * The overlay module deliberately does NOT enter this expression — committed reads
	 * bypass the overlay entirely, so its own snapshot behaviour is irrelevant. Unlike
	 * {@link concurrencyMode}, which is the weaker-of because merged reads touch both.
	 *
	 * A getter, not a stored field, for the same reason as `concurrencyMode`: the value
	 * is read live off the underlying each plan.
	 *
	 * See `docs/module-authoring.md` § "Committed-Snapshot Reads (`_readCommitted`)".
	 */
	get readCommittedSnapshot(): boolean {
		return this.underlying.readCommittedSnapshot === true;
	}

	/**
	 * Gets the underlying table state for a table.
	 */
	getUnderlyingState(schemaName: string, tableName: string): UnderlyingTableState | undefined {
		const key = `${schemaName}.${tableName}`.toLowerCase();
		return this.underlyingTables.get(key);
	}

	/**
	 * Sets underlying table state.
	 */
	private setUnderlyingState(schemaName: string, tableName: string, state: UnderlyingTableState): void {
		const key = `${schemaName}.${tableName}`.toLowerCase();
		this.underlyingTables.set(key, state);
	}

	/**
	 * Removes underlying table state.
	 */
	private removeUnderlyingState(schemaName: string, tableName: string): void {
		const key = `${schemaName}.${tableName}`.toLowerCase();
		this.underlyingTables.delete(key);
	}

	/**
	 * Gets the overlay state for a specific connection and table.
	 */
	getConnectionOverlay(db: Database, schemaName: string, tableName: string): ConnectionOverlayState | undefined {
		const key = this.makeConnectionOverlayKey(db, schemaName, tableName);
		return this.connectionOverlays.get(key);
	}

	/**
	 * Sets the overlay state for a specific connection and table.
	 */
	setConnectionOverlay(db: Database, schemaName: string, tableName: string, state: ConnectionOverlayState): void {
		const key = this.makeConnectionOverlayKey(db, schemaName, tableName);
		this.connectionOverlays.set(key, state);
	}

	/**
	 * Frees the in-memory staging (overlay) table backing `state` by calling the overlay
	 * module's `destroy`, so its manager entry (and the rows it holds) is removed from the
	 * overlay module's table registry rather than leaking there for the life of the
	 * `Database`. This is the single sink every overlay-discard path funnels through —
	 * without it, `MemoryTableModule.tables` accumulates one dead `_overlay_<table>_<id>`
	 * entry per writing transaction (and one more per `alterPrimaryKey` overlay swap — the
	 * only DDL path left that replaces an overlay rather than adopting in place), unbounded.
	 *
	 * The connection the overlay registered with the `Database` on its first write is evicted
	 * too. Overlay names are never reused, so nothing could pick that connection up again, and
	 * no `drop table` names it: left registered, one dead connection per writing transaction
	 * would receive every later begin / savepoint / commit broadcast until the db closes.
	 *
	 * `MemoryTableManager.destroy` rolls back the overlay's own pending layer and clears its
	 * connections. The engine makes no further call on the evicted connection, even from a
	 * commit or savepoint broadcast already under way (docs/invariants.md TXN-001).
	 *
	 * Defensive on a missing schema: real overlays always carry one (`createOverlaySchema`),
	 * so a schemaless state can only be a malformed/test-fabricated one — skip rather than throw.
	 */
	private async releaseOverlayTable(state: ConnectionOverlayState): Promise<void> {
		const overlaySchema = state.overlayTable.tableSchema;
		if (!overlaySchema) return;
		await this.overlayModule.destroy(
			state.db,
			undefined,
			overlaySchema.vtabModuleName,
			overlaySchema.schemaName,
			overlaySchema.name,
		);
		(state.db as DatabaseInternal).removeConnectionsForTable(overlaySchema.schemaName, overlaySchema.name);
	}

	/**
	 * Removes the overlay state for a specific connection and table, first releasing its
	 * staging table so it does not leak (see {@link releaseOverlayTable}). Async because the
	 * release drives the overlay module's `destroy`; all callers (`clearOverlay`, `alterSchema`)
	 * are already async and `await` it. Called on the rollback / alter-schema / rollback-to-
	 * pre-overlay-savepoint discard paths.
	 */
	async clearConnectionOverlay(db: Database, schemaName: string, tableName: string): Promise<void> {
		const key = this.makeConnectionOverlayKey(db, schemaName, tableName);
		const state = this.connectionOverlays.get(key);
		if (!state) return;
		await this.releaseOverlayTable(state);
		this.connectionOverlays.delete(key);
	}

	/**
	 * Discards the key index of every overlay staged against `db` (see
	 * `ConnectionOverlayState.keyIndex`). Called on rollback to a savepoint, which restores
	 * overlay rows outside `IsolatedTable`'s write path. Matched by the state's `db` rather
	 * than by table name, so a renamed table's overlay is reached whichever `IsolatedTable`
	 * owns the registered connection.
	 */
	invalidateOverlayKeyIndexes(db: Database): void {
		for (const state of this.connectionOverlays.values()) {
			if (state.db === db) invalidateOverlayKeyIndex(state);
		}
	}

	/**
	 * Runs one DDL against `schemaName.tableName`, then discards the key index of each of that
	 * table's overlays, on every `Database`, whether the DDL succeeded or not. ALTER TABLE
	 * rewrites overlay rows outside `IsolatedTable`'s write path (deletion markers dropped and
	 * reinserted, a NOT NULL backfill that re-keys them) and `set collate` on a key column
	 * changes the key encoding itself. Index DDL moves no keys today; it is included so the
	 * rule stays "every DDL that touches overlays invalidates".
	 */
	private async invalidatingOverlayKeyIndexes<T>(schemaName: string, tableName: string, ddl: () => Promise<T>): Promise<T> {
		try {
			return await ddl();
		} finally {
			for (const key of this.connectionScopedKeys(this.connectionOverlays, schemaName, tableName)) {
				invalidateOverlayKeyIndex(this.connectionOverlays.get(key)!);
			}
		}
	}

	/**
	 * Returns (creating if absent) the set of savepoint depths that pre-date the overlay
	 * for this connection+table.  Shared across all IsolatedTable instances in the
	 * same connection so that ensureOverlay() on any instance sees the correct set.
	 */
	getPreOverlaySavepoints(db: Database, schemaName: string, tableName: string): Set<number> {
		const key = this.makeConnectionOverlayKey(db, schemaName, tableName);
		let set = this.preOverlaySavepoints.get(key);
		if (!set) {
			set = new Set();
			this.preOverlaySavepoints.set(key, set);
		}
		return set;
	}

	/** Removes the pre-overlay savepoint set for a connection+table. */
	clearPreOverlaySavepoints(db: Database, schemaName: string, tableName: string): void {
		const key = this.makeConnectionOverlayKey(db, schemaName, tableName);
		this.preOverlaySavepoints.delete(key);
	}

	/**
	 * Returns every key of a connection-scoped map (`<dbId>:<schema>.<table>`, the
	 * shape of {@link connectionOverlays} / {@link preOverlaySavepoints} /
	 * {@link connectionInFlight}) that belongs to `schemaName.tableName`, across ALL
	 * db ids. Those maps embed the db id as a prefix, so a per-table sweep is a suffix
	 * match on `:<schema>.<table>`. Keys are stored lowercased, so the suffix is too.
	 *
	 * The keys are materialized into an array rather than yielded, so callers may
	 * delete or re-key entries while walking the result.
	 */
	private connectionScopedKeys(map: ReadonlyMap<string, unknown>, schemaName: string, tableName: string): string[] {
		const suffix = `:${schemaName}.${tableName}`.toLowerCase();
		const keys: string[] = [];
		for (const key of map.keys()) {
			if (key.endsWith(suffix)) keys.push(key);
		}
		return keys;
	}

	/**
	 * Commits every overlay this db-transaction staged as ONE coordinated two-phase
	 * flush, instead of each table flushing+committing its own underlying
	 * independently. The per-table approach tears a multi-table commit: table A's
	 * underlying `commit()` durably lands (and, for a shared-coordinator
	 * `quereus-store`, flushes *every* pending table) before table B has even
	 * applied, so a failure in B leaves A committed. See the fix ticket and
	 * `quereus-store/README` § "Atomic multi-store commit".
	 *
	 * Phase 1 (apply): for every staged overlay, begin its underlying table and
	 * apply the overlay's rows WITHOUT committing (see {@link applyOverlayToUnderlying}).
	 * For a `quereus-store` underlying, every table's writes accumulate in the
	 * module's single shared coordinator (the first `begin()` opens it; the rest are
	 * idempotent no-ops).
	 *
	 * Phase 2 (commit): once ALL overlays have applied, commit the affected
	 * underlying tables. For `quereus-store` the first `commit()` flushes every
	 * table's ops in one atomic coordinator commit — a single `AtomicBatch.write()`
	 * on a provider that exposes `beginAtomicBatch` — and the rest no-op. For an
	 * underlying with per-table transaction domains (the memory vtab), each table
	 * commits independently.
	 *
	 * On any Phase-1 error, roll back every underlying begun so far and rethrow;
	 * nothing was committed, so the transaction aborts atomically. Because all the
	 * fallible data work (constraint re-checks, injected/IO write errors) happens in
	 * Phase 1 before any commit, a data-driven abort is always clean. Full
	 * crash-atomicity across the commit phase itself is contingent on the underlying
	 * exposing a shared atomic commit domain (see docs/design-isolation-challenges.md
	 * § "Commit Failure Recovery").
	 *
	 * A poisoned overlay aborts the whole commit before any apply — mirroring the
	 * per-connection `assertOverlayUsable` check, now with the added benefit that no earlier
	 * table is left committed. The overlay is left intact so the ensuing rollback discards
	 * it. Two DDLs poison: a cross-connection ALTER (rows left in the pre-alter layout) and
	 * a cross-connection DROP TABLE (the table is gone; see {@link destroy}).
	 *
	 * Driven once per db-transaction: the first `IsolatedConnection.commit()` in the
	 * database's commit loop runs this whole flush and clears every overlay, so the
	 * remaining connections find no overlay for their table and this is a no-op — no
	 * explicit "already flushed" latch is needed, the cleared-overlay state guards
	 * itself.
	 *
	 * **Invariant: every staged overlay resolves to an underlying table here, or is
	 * poisoned.** The table-lifecycle hooks are what keep that true — {@link destroy}
	 * discards or poisons the overlays of a dropped table across every connection, and
	 * {@link adoptRename} re-connects the underlying under the new name whenever it re-keys
	 * an overlay onto it. The poison check above is the enforcement point: it runs BEFORE
	 * the `underlyingTables` lookup, so a dropped table's surviving foreign overlay raises
	 * its poison message rather than the orphan error below. A miss that is neither resolved
	 * nor poisoned is therefore a layer-invariant violation, not a routine condition, and is
	 * raised as `StatusCode.INTERNAL`: the alternative — dropping the staged rows and letting
	 * the commit report success — is silent data loss. Only a CLEAN overlay
	 * (`hasChanges === false`) may miss harmlessly; it staged nothing, so it is discarded.
	 */
	async commitConnectionOverlays(db: Database): Promise<void> {
		const overlays = this.overlaysToFlush(db);

		// Phase 1: apply every staged overlay to its underlying WITHOUT committing.
		const applied: VirtualTable[] = [];
		try {
			for (const { state, underlyingTable } of overlays) {
				if (!state.hasChanges || !underlyingTable) continue;
				// Track BEFORE applying: applyOverlayToUnderlying begins the underlying up
				// front, so a mid-apply throw still needs this table in the rollback set.
				applied.push(underlyingTable);
				await applyOverlayToUnderlying(underlyingTable, state, this.tombstoneColumn);
			}
		} catch (error) {
			// Nothing committed yet — roll back every underlying we began so no table is
			// left half-applied, then propagate (the transaction aborts atomically). For a
			// shared-coordinator store the first rollback discards all pending ops and the
			// rest no-op. allSettled mirrors the engine's own rollback-during-abort posture
			// in database-transaction.ts (rollback failures must not mask the original error).
			await Promise.allSettled(applied.map(underlyingTable => underlyingTable.rollback?.()));
			throw error;
		}

		// Phase 2: commit the affected underlyings. For a shared-coordinator store the
		// first commit flushes all tables in one atomic batch and the rest no-op; for
		// per-table domains (memory) each commits independently.
		for (const underlyingTable of applied) {
			await underlyingTable.commit?.();
		}

		// Clear every overlay for this db — the transaction's staged state is now
		// durable (or was empty). Every key cleared here was either applied above
		// (`hasChanges`) or staged nothing; a staged overlay that could not be applied
		// threw INTERNAL before Phase 1 and never reaches this point. Subsequent
		// IsolatedConnection.commit()s in the loop find no overlay and no-op. Pre-overlay
		// savepoint sets are cleared per table by each connection's onConnectionCommit
		// (which also covers a table that has savepoints but never got an overlay).
		await this.removeOverlays(overlays);
	}

	/**
	 * `VirtualTableModule.beforeEarlyCommit`, set on the wrapped module: writes this database's
	 * staged rows into their underlying tables without committing, for a commit the wrapped module
	 * is about to make in the middle of the transaction. The overlays then go, because their rows
	 * are the wrapped module's now, and the transaction's next write starts a new one.
	 *
	 * The commit covers rows the wrapped module already holds, which can be a materialized view's:
	 * those go straight to the backing host ({@link getBackingHost}), ahead of the staged rows
	 * they were derived from. Overlays of other databases stay as they are.
	 */
	private async applyOverlaysForEarlyCommit(db: Database): Promise<void> {
		const overlays = this.overlaysToFlush(db);
		try {
			for (const { state, underlyingTable } of overlays) {
				if (!state.hasChanges || !underlyingTable) continue;
				await this.restoreWithheldMarkers(state);
				await applyOverlayToUnderlying(underlyingTable, state, this.tombstoneColumn);
			}
		} catch (error) {
			// Rows already applied stay pending in the underlying beside the overlay that holds
			// them, so a commit would apply them twice. Undoing them there would also undo the view
			// rows it was holding before.
			const cause = error instanceof Error ? error.message : String(error);
			for (const { state } of overlays) {
				if (state.hasChanges) state.poison = { message: this.buildEarlyCommitPoisonMessage(cause) };
			}
			throw error;
		}
		await this.removeOverlays(overlays);
		for (const { key } of overlays) this.markOpenSavepointsPreOverlay(db, key);
	}

	/**
	 * Every overlay of `db`, checked to be flushable: throws, before anything is applied, if one is
	 * poisoned or has staged rows with no underlying table to take them (see the invariant on
	 * {@link commitConnectionOverlays}).
	 */
	private overlaysToFlush(db: Database): OverlayToFlush[] {
		const prefix = `${this.getDbId(db)}:`;
		const overlays: OverlayToFlush[] = [];
		for (const [key, state] of this.connectionOverlays.entries()) {
			if (!key.startsWith(prefix)) continue;
			// A poisoned overlay can neither be flushed nor merged (its rows are in the
			// pre-alter column layout). Abort the whole commit before applying anything;
			// the overlay is left intact so the ensuing rollback discards it (and its
			// poison). A poisoned overlay always has hasChanges === true.
			if (state.poison) {
				throw new QuereusError(state.poison.message, StatusCode.CONSTRAINT);
			}
			// The overlay key is `<dbId>:<schema>.<table>`; the suffix after the dbId is
			// exactly the `underlyingTables` key (both lowercased).
			const underlyingKey = key.slice(prefix.length);
			const underlyingTable = this.underlyingTables.get(underlyingKey)?.underlyingTable;
			if (!underlyingTable && state.hasChanges) {
				throw new QuereusError(
					`Isolation layer: staged overlay '${key}' has no underlying table '${underlyingKey}' to flush. `
					+ `A table-lifecycle hook (destroy / renameTable) failed to keep the overlay and underlying maps in step.`,
					StatusCode.INTERNAL,
				);
			}
			overlays.push({ key, state, underlyingTable });
		}
		return overlays;
	}

	/** Forgets flushed overlays and frees their staging tables. */
	private async removeOverlays(overlays: readonly OverlayToFlush[]): Promise<void> {
		for (const { key, state } of overlays) {
			await this.releaseOverlayTable(state);
			this.connectionOverlays.delete(key);
		}
	}

	/**
	 * Records every open savepoint as older than the next overlay of `key`'s table, so that rolling
	 * back to one of them discards that overlay whole. For an overlay removed in mid-transaction.
	 *
	 * Only when the table has a connection under its present name. After a rename it has none until
	 * its next access: the one registered then is replayed the open savepoints and records them
	 * itself, while a set recorded here would have no connection to clear it when the transaction
	 * ends, and would act on the savepoints of a later one.
	 */
	private markOpenSavepointsPreOverlay(db: Database, key: string): void {
		const internal = db as DatabaseInternal;
		const tableKey = key.slice(key.indexOf(':') + 1);
		if (!internal.getConnectionsForTable(tableKey).some((connection: VirtualTableConnection) => connection.isCovering)) return;
		this.preOverlaySavepoints.set(key, new Set(Array.from({ length: internal.getActiveSavepointDepth() }, (_, depth) => depth)));
	}

	/** Puts the {@link withheldMarkers} of `state` back into its overlay, once. */
	private async restoreWithheldMarkers(state: ConnectionOverlayState): Promise<void> {
		const markers = this.withheldMarkers.get(state);
		if (!markers) return;
		this.withheldMarkers.delete(state);
		await reinsertPkRekeyMarkers(state, markers);
	}

	/**
	 * Coalesces concurrent covering-connection builds for one (db, table) onto a
	 * single in-flight promise, keyed identically to {@link connectionOverlays}
	 * (see {@link connectionInFlight}).
	 *
	 * On a cache hit, returns the existing in-flight build so a concurrent peer
	 * resolves to the SAME covering connection. On a miss, calls `build()` and
	 * stores the returned promise with **no `await` between the `get` and the
	 * `set`** — `build()` runs its synchronous prefix (including the
	 * covering-reuse lookup) and returns at its first `await`, so a second caller
	 * cannot interleave into the synchronous get→set region and always observes
	 * the populated memo. This holds regardless of where the build's internal
	 * `await`s fall or how microtasks order.
	 *
	 * The memo is cleared on settle (fulfil AND reject), identity-guarded so a
	 * later rebuild's promise is never clobbered by an earlier build's clear — a
	 * failed build must let the next read retry.
	 */
	coalesceConnectionBuild(
		db: Database,
		schemaName: string,
		tableName: string,
		build: () => Promise<VirtualTableConnection>,
	): Promise<VirtualTableConnection> {
		const key = this.makeConnectionOverlayKey(db, schemaName, tableName);
		const existing = this.connectionInFlight.get(key);
		if (existing) return existing;

		const inFlight = build();
		this.connectionInFlight.set(key, inFlight);
		const clear = (): void => {
			if (this.connectionInFlight.get(key) === inFlight) this.connectionInFlight.delete(key);
		};
		inFlight.then(clear, clear);
		return inFlight;
	}

	/**
	 * Creates a unique key for connection-scoped overlay storage.
	 * Uses the database instance's identity as the connection identifier.
	 */
	private makeConnectionOverlayKey(db: Database, schemaName: string, tableName: string): string {
		// Use a unique ID from the database instance or its transaction context
		// For now, we use the database's object identity via a WeakMap approach
		// But since we can't easily get a stable ID, we'll use a simple counter
		// that gets assigned to each database instance on first access
		const dbId = this.getDbId(db);
		return `${dbId}:${schemaName}.${tableName}`.toLowerCase();
	}

	/** WeakMap to assign stable IDs to database instances */
	private static dbIdMap = new WeakMap<Database, number>();
	private static nextDbId = 1;

	private getDbId(db: Database): number {
		let id = IsolationModule.dbIdMap.get(db);
		if (id === undefined) {
			id = IsolationModule.nextDbId++;
			IsolationModule.dbIdMap.set(db, id);
		}
		return id;
	}

	/**
	 * Returns capabilities combining underlying module with isolation guarantees.
	 *
	 * `ddlTransactionality` is forwarded verbatim through the spread — the wrapper
	 * NEVER upgrades it. An underlying DDL-commit makes the overlays' rows durable
	 * along with its own ({@link applyOverlaysForEarlyCommit}), or leaves them staged
	 * when it has nothing of its own to commit. Forwarding the underlying's (pessimistic)
	 * value is the honest choice; only `isolation` / `savepoints` are augmented, since the
	 * wrapper genuinely adds those.
	 */
	getCapabilities(): ModuleCapabilities {
		const underlyingCaps = this.underlying.getCapabilities?.() ?? {};
		return {
			...underlyingCaps,
			isolation: true,
			savepoints: true,
		};
	}

	/**
	 * Forwards mapping-advertisement discovery to the underlying module.
	 *
	 * The lens compiler's advertisement resolver reaches a basis table's
	 * `vtabModule` — which is this wrapper when a memory/store basis is isolated —
	 * and calls the optional `getMappingAdvertisements` hook. A decomposition's
	 * storage/access shape is a property of the underlying basis relations and is
	 * isolation-transparent (the overlay does not change the decomposition shape),
	 * so a straight delegate is correct. Without this forward, `quereus.lens.decomp.*`
	 * tags on isolation-wrapped basis tables are silently dropped and a logical
	 * table over the decomposition fails body compilation with "no basis backing".
	 *
	 * Assigned in the constructor only when the underlying implements it, so the wrapper's
	 * presence mirrors the underlying's (see `WRAPPER_HOOK_POLICY` in `hook-policy.ts`).
	 */
	getMappingAdvertisements?: (db: Database, basisSchema: Schema) => readonly MappingAdvertisement[];

	/**
	 * Forwards the content-store capability to the underlying module.
	 *
	 * A table's content store keeps the content its reference columns name OUTSIDE the rows,
	 * and `put` / `stat` / `read` take no engine lock and are not part of any transaction
	 * (docs/module-content-store.md § Rules the design keeps, rule 4). So the per-connection
	 * overlay of uncommitted rows has nothing to stage here and a straight delegate is correct:
	 * a reference staged in the overlay is just text, and the bytes it names were stored before
	 * the transaction opened.
	 *
	 * Assigned in the constructor only when the underlying implements it, so the wrapper's
	 * presence mirrors the underlying's (see `WRAPPER_HOOK_POLICY` in `hook-policy.ts`) —
	 * presence IS the capability, and `Table.getContentStore()` must answer `undefined` for a
	 * wrapped module that keeps no content outside its rows.
	 */
	getContentStore?: (db: Database, schemaName: string, tableName: string) => ContentStore | undefined;

	/**
	 * Forwards APPLY SCHEMA's batch-begin signal to the underlying module.
	 *
	 * APPLY SCHEMA's migration loop fires `beginSchemaBatch`/`endSchemaBatch`
	 * on the *registered* module that owns each table — which is this wrapper
	 * when a basis is isolated. A batching-capable underlying module folds the
	 * whole APPLY SCHEMA into a single substrate commit by opening a batch here
	 * that its subsequent create/destroy/alter callbacks (which IsolationModule
	 * forwards to the underlying) join. Without this forward the underlying is
	 * never reached and silently falls back to per-DDL commits.
	 *
	 * This is a straight delegate to the underlying: APPLY SCHEMA migrations are
	 * DDL against the underlying substrate, not staged data writes, so the
	 * per-connection overlays do not participate. Overlays hold uncommitted
	 * *data* writes inside a user transaction; schema DDL does not route through
	 * them, so there is nothing for the overlay/commit lifecycle to flush as
	 * part of the batch.
	 *
	 * Assigned in the constructor only when the underlying implements it. Presence is not
	 * cosmetic here: `apply schema` refuses a one-step primary-key rebuild when ANY
	 * registered module defines `endSchemaBatch`, because such a module could refuse the
	 * commit after the rebuild has already committed its row copy, and the undo for that
	 * would be a second rebuild (`rebuildWouldBeOnlyEffect` in
	 * `runtime/emit/schema-declarative.ts`). It reads presence WITHOUT calling the hook, so
	 * an unconditional definition disabled that rebuild in every database with the wrapper
	 * registered — including store-backed ones, since the store defines neither hook.
	 */
	beginSchemaBatch?: (db: Database, schemaName: string) => Promise<void>;

	/**
	 * Forwards APPLY SCHEMA's batch-end signal to the underlying module.
	 * See `beginSchemaBatch` for why a straight delegate is correct, and why presence
	 * mirrors the underlying rather than being unconditional.
	 */
	endSchemaBatch?: (db: Database, schemaName: string, error?: unknown) => Promise<void>;

	/**
	 * Forwards APPLY SCHEMA's lens deployment notification to the underlying module.
	 *
	 * A logical `apply schema X` fires `notifyLensDeployment` on the *registered*
	 * module (this wrapper when a basis is isolated), handing it the freshly
	 * deployed `LensDeploymentSnapshot` so a basis-backing module can reconcile its
	 * storage against the new lens. The deployed lens shape is a property of the
	 * declared logical/basis schemas and is isolation-transparent (the overlay does
	 * not change it), so a straight delegate is correct — mirroring the
	 * `getMappingAdvertisements` forward. Without this forward an isolation-wrapped
	 * basis module would silently never hear the deployment.
	 *
	 * Assigned in the constructor only when the underlying implements it, so the wrapper's
	 * presence mirrors the underlying's (see `WRAPPER_HOOK_POLICY` in `hook-policy.ts`).
	 */
	notifyLensDeployment?: (db: Database, logicalSchemaName: string, snapshot: LensDeploymentSnapshot) => void | Promise<void>;

	/**
	 * Forwards module registration to the underlying module.
	 *
	 * `Database.registerModule` calls `onRegister` on the REGISTERED module, which is this
	 * wrapper when a store is isolated. The underlying module uses it to subscribe to the
	 * database's schema-change notifier before any statement runs; without this forward an
	 * isolation-wrapped store would fall back to subscribing lazily at its first table
	 * hook and would silently drop a view created ahead of that.
	 *
	 * Which `Database` the module serves is isolation-transparent, so a straight delegate
	 * is correct; a throw must propagate (it fails the registration by contract).
	 *
	 * Assigned in the constructor only when the underlying implements it, so the wrapper's
	 * presence mirrors the underlying's (see `WRAPPER_HOOK_POLICY` in `hook-policy.ts`).
	 */
	onRegister?: (db: Database, moduleName: string) => void;

	/**
	 * Forwards the view / materialized-view catalog-persistability veto to the underlying
	 * module.
	 *
	 * `allModules()` yields the REGISTERED module, which is this wrapper when a store is
	 * isolated — so without this forward an isolation-wrapped store would never be
	 * consulted and would keep the silent-drop bug (a view it cannot persist creates
	 * "successfully" and vanishes on reopen). Whether a catalog entry is encodable is a
	 * property of the definition text, not of the overlay, so a straight delegate is
	 * correct; the throw must propagate (that is the entire point of the hook).
	 *
	 * Assigned in the constructor only when the underlying implements it, so the wrapper's
	 * presence mirrors the underlying's (see `WRAPPER_HOOK_POLICY` in `hook-policy.ts`). `anyModuleCanVeto`
	 * in `schema/catalog-persistability.ts` reads presence to skip the veto pass entirely;
	 * mirroring only lets it skip more often.
	 */
	assertCatalogObjectPersistable?: (db: Database, kind: CatalogObjectKind, object: ViewSchema | TableSchema) => void;

	/**
	 * Forwards the wait for saved schema changes to the underlying module, which is the one that
	 * writes the catalog. The engine asks only registered modules, so without this forward a
	 * statement on an isolated store would return before its change is saved. The overlay holds
	 * rows, never schema, so it adds nothing to wait for.
	 */
	whenSchemaPersisted?: () => Promise<void>;

	/**
	 * Delegates access plan selection to the underlying module.
	 * This ensures the query planner knows about indexes and can generate
	 * appropriate FilterInfo for index scans.
	 *
	 * `request.limit` / `offset` are forwarded unchanged even though the merged read can
	 * discard committed rows the overlay shadows. The underlying may only PRICE against
	 * them and pick a plan that needs them (the store's `rowsToProduce`, an ordered arm
	 * that exists only under a bound); the stop itself arrives as `FilterInfo.limit` at
	 * `query()` time, which `IsolatedTable` withholds from both sides of a merged read and
	 * applies to the merged stream instead. A read with no staged rows for the table keeps
	 * the underlying's early stop.
	 */
	// NOTE: always defined, with a fabricated full-scan plan when the underlying has none, and
	// that IS answered on the underlying's behalf: several planner rules gate on presence
	// (`rule-select-access-path.ts`, `rule-grow-retrieve.ts`, `rule-lateral-top1-asof.ts`,
	// `rule-key-set-seek.ts`, `index-nested-loop.ts`). It stays `'own'` because presence here
	// buys a planning ROUTE, not a capability: every such rule must still accept the plan it
	// gets back, and a fabricated full scan is what the engine's own fallback would read
	// anyway, so the rows are identical and only the chosen shape can differ. Mirror it and
	// reclassify in hook-policy.ts if a site ever takes presence as permission to SKIP the
	// plan it would otherwise have to honour.
	getBestAccessPlan(
		db: Database,
		tableInfo: TableSchema,
		request: BestAccessPlanRequest
	): BestAccessPlanResult {
		if (!this.underlying.getBestAccessPlan) {
			// Return a default full scan plan if underlying doesn't implement getBestAccessPlan.
			// This is the only place the layer BUILDS a plan rather than passing the
			// underlying module's through: it claims no filter and never sets
			// `provablyEmpty`, which is the safe answer — a fabricated proof would delete a
			// read that must happen.
			// A measured 0 is relayed as 0 but priced as one row, the engine-wide rule
			// (docs/optimizer-costing.md § Base-table row estimates).
			const rows = request.estimatedRows ?? 1000;
			return {
				handledFilters: request.filters.map(() => false),
				rows,
				cost: Math.max(1, rows),
			};
		}
		return this.underlying.getBestAccessPlan(db, tableInfo, request);
	}

	/**
	 * Creates a new isolated table wrapping an underlying table.
	 *
	 * The overlay is NOT created here - it's created lazily on first write
	 * by each IsolatedTable instance, and stored in connection-scoped storage.
	 */
	async create(db: Database, tableSchema: TableSchema): Promise<IsolatedTable> {
		// 1. Create the underlying table
		const underlyingTable = await this.underlying.create(db, tableSchema);

		// 2. Store underlying state (overlay is per-connection, created lazily)
		const state: UnderlyingTableState = { underlyingTable };
		this.setUnderlyingState(tableSchema.schemaName, tableSchema.name, state);

		// 3. Return wrapped table (overlay will be created lazily on first write).
		//    Keyed off the schema's own (schemaName, name) — the pair `underlyingTables` uses —
		//    never off the underlying table's self-reported names (see IsolatedTable's ctor doc).
		return new IsolatedTable(db, this, tableSchema.schemaName, tableSchema.name, underlyingTable);
	}

	/**
	 * Connects to an existing isolated table.
	 *
	 * Each connect() call returns a fresh IsolatedTable that shares:
	 * - The underlying table (with all connections)
	 * - The overlay table (with the same connection/transaction context)
	 *
	 * The overlay is created lazily on first write.
	 *
	 * A committed-snapshot connect (`_readCommitted`) is the one exception: it gets its
	 * OWN underlying handle and never touches `underlyingTables` — see below.
	 */
	async connect(
		db: Database,
		pAux: unknown,
		moduleName: string,
		schemaName: string,
		tableName: string,
		options: BaseModuleConfig,
		tableSchema?: TableSchema
	): Promise<IsolatedTable> {
		// When the planner requested a committed-snapshot read (committed.<table>), bypass
		// the per-connection overlay so reads reflect only persisted underlying state.
		const readCommitted = (options as { _readCommitted?: boolean } | undefined)?._readCommitted === true;

		if (readCommitted) {
			return this.connectCommitted(db, pAux, moduleName, schemaName, tableName, options, tableSchema);
		}

		// Check for existing underlying table
		let state = this.getUnderlyingState(schemaName, tableName);

		if (!state) {
			// No existing underlying - connect to it
			const underlyingTable = await this.underlying.connect(
				db, pAux, moduleName, schemaName, tableName, options, tableSchema
			);

			state = { underlyingTable };
			this.setUnderlyingState(schemaName, tableName, state);
		}

		// Return a fresh IsolatedTable instance that will look up its overlay
		// from connection-scoped storage (shared with other instances in same transaction).
		// Pass the connect-time (schemaName, tableName) — the pair `underlyingTables` is keyed
		// by — never the underlying's self-reported names (see IsolatedTable's ctor doc).
		return new IsolatedTable(db, this, schemaName, tableName, state.underlyingTable, false);
	}

	/**
	 * Opens a DEDICATED underlying handle for a committed-snapshot read, forwarding the
	 * caller's `options` (already carrying `_readCommitted`) so the underlying can honour
	 * the flag. `underlyingTables` is neither read nor written here — the writer's memoized
	 * handle stays untouched in both directions.
	 *
	 * "Dedicated" is what this asks of the underlying, not what it can guarantee: a module
	 * whose `connect` re-serves a cached instance per table key (`StoreModule` does) hands
	 * back the writer's object anyway. That is precisely why {@link readCommittedSnapshot}
	 * mirrors the underlying instead of claiming safety unconditionally.
	 *
	 * **Why a fresh handle per committed read, rather than sharing the memoized one.**
	 * The memoized handle is the WRITER's: `commitConnectionOverlays` flushes staged rows
	 * through it incrementally (Phase 1 begins the underlying and applies row by row;
	 * Phase 2 commits), so a read delegating to it between the phases observes a partially
	 * applied batch — defeating the underlying's own atomic commit one level up.
	 *
	 * **Why it is not memoized alongside the writer handle either.** A `_readCommitted`
	 * `MemoryTable` pins its read layer at the first scan pull and serves that layer for
	 * the life of the instance (`MemoryTable.ensureConnection`, the `readCommitted` arm).
	 * A handle memoized for the table's lifetime would therefore serve the SAME committed
	 * state forever, going arbitrarily stale, and would keep that committed layer reachable
	 * for as long as the table exists. A stale-forever snapshot is worse than the tear.
	 * Not memoizing also keeps `destroy`/`renameTable`/the attach seams free of a second
	 * eviction: nothing new ever lands in `underlyingTables`.
	 *
	 * The per-read connect is cheap for both in-tree underlyings — `MemoryTableModule.connect`
	 * is a map lookup plus a `new MemoryTable(...)` (the manager connection and layer pin
	 * happen later, at the first scan pull), and `StoreModule.connect` returns its own
	 * memoized `StoreTable` on a map hit. Neither performs I/O per committed read. An
	 * out-of-tree underlying with an expensive `connect` pays it per committed read, which
	 * is the accepted cost of not freezing the snapshot.
	 *
	 * The handle is released by {@link IsolatedTable.disconnect} — required on the memory
	 * path, where disconnect is what removes the reader's connection, and with it the
	 * committed layer it pinned, from the manager.
	 */
	private async connectCommitted(
		db: Database,
		pAux: unknown,
		moduleName: string,
		schemaName: string,
		tableName: string,
		options: BaseModuleConfig,
		tableSchema?: TableSchema
	): Promise<IsolatedTable> {
		const committedUnderlying = await this.underlying.connect(
			db, pAux, moduleName, schemaName, tableName, options, tableSchema
		);
		return new IsolatedTable(db, this, schemaName, tableName, committedUnderlying, true);
	}

	/**
	 * Destroys the underlying table, then resolves every connection's staged state for it.
	 *
	 * DROP TABLE is not transaction-scoped: the table is gone for *every* connection the
	 * moment this returns, so no overlay staging writes against it can ever be flushed.
	 * What differs is who gets told. Per overlay key matching the dropped table (both maps
	 * are keyed `<dbId>:<schema>.<table>`, so the sweep spans all db ids):
	 *
	 * - **The dropping connection's own overlay** is discarded silently. It issued the DROP;
	 *   there is nobody to notify.
	 * - **A foreign overlay with staged rows** (`hasChanges`) is **poisoned**, not swept.
	 *   Sweeping it let that connection commit against an empty overlay set and report
	 *   success after its rows were thrown away — silent cross-connection data loss. Poison
	 *   makes its next read/write/commit throw `CONSTRAINT` (see
	 *   {@link IsolatedTable.assertOverlayUsable} and the poison check at the head of
	 *   {@link commitConnectionOverlays}, which precedes the `underlyingTables` lookup and so
	 *   raises the poison message rather than the orphan INTERNAL error). An already-poisoned
	 *   overlay keeps its original message — the first cause is the one worth reporting.
	 * - **A foreign overlay with no staged rows** is discarded: it staged nothing, so nothing
	 *   is lost.
	 *
	 * `preOverlaySavepoints` is swept for every matching key whose overlay did NOT survive.
	 * A surviving poisoned overlay keeps its set: `ensureOverlay` padding still consults it,
	 * and the owning connection's `onConnectionRollback` reaps it when its failed commit
	 * rolls back. Without the sweep, an abandoned set outlived the table for the lifetime of
	 * the `Database` (nothing else is keyed to reap it once the table is gone).
	 *
	 * Nothing is discarded or poisoned until the underlying destroy SUCCEEDS. A throwing
	 * `underlying.destroy` means the table still exists, so every connection's staged
	 * writes are still flushable and every map entry must survive untouched — the same
	 * reason {@link renameTable} delegates before calling {@link adoptRename}.
	 *
	 * NOTE: poison rides on the `ConnectionOverlayState`, not on its rows, so a foreign
	 * connection that later unwinds every staged row past the drop (rollback to a savepoint
	 * taken after the overlay existed) still fails its commit. Deliberately over-strict —
	 * the table is gone either way. If a caller ever needs the clean-unwind case to commit,
	 * re-evaluate the poison on `onConnectionRollbackToSavepoint` rather than special-casing
	 * here.
	 *
	 * NOTE: a connection whose own overlay was already poisoned (by another connection's
	 * ALTER) escapes that poison for this table by dropping it — the own-overlay branch
	 * deletes the state, poison and all. Correct as written: the rows it discards belong to
	 * a table this connection just asked to remove. If poison ever carries a cause that
	 * outlives the table, gate the own-overlay delete on it.
	 *
	 * NOTE: this mutates `connectionOverlays` while a foreign connection may be mid-scan in
	 * `IsolatedTable.query`'s merged branch — that scan will keep merging against an overlay
	 * whose underlying is now destroyed. The module clamps to `'reentrant-reads'`, so no
	 * in-tree host reaches it. If a host ever runs a DROP concurrently with a foreign scan,
	 * the merged iterator needs a per-scan snapshot of the overlay + underlying pair.
	 */
	async destroy(
		db: Database,
		pAux: unknown,
		moduleName: string,
		schemaName: string,
		tableName: string
	): Promise<void> {
		await this.underlying.destroy(db, pAux, moduleName, schemaName, tableName);
		this.removeUnderlyingState(schemaName, tableName);

		const ownKey = this.makeConnectionOverlayKey(db, schemaName, tableName);
		const survivingKeys = new Set<string>();
		for (const key of this.connectionScopedKeys(this.connectionOverlays, schemaName, tableName)) {
			const state = this.connectionOverlays.get(key)!;
			if (key !== ownKey && state.hasChanges) {
				if (!state.poison) {
					state.poison = { message: this.buildDropPoisonMessage(schemaName, tableName) };
				}
				survivingKeys.add(key);
				continue;
			}
			// Own overlay, or a foreign CLEAN one — abandoned here, so free its staging table.
			// A surviving poisoned foreign overlay is intentionally NOT released: it stays
			// installed and is freed later when its owning connection rolls back (which routes
			// through clearConnectionOverlay → releaseOverlayTable).
			await this.releaseOverlayTable(state);
			this.connectionOverlays.delete(key);
		}
		for (const key of this.connectionScopedKeys(this.preOverlaySavepoints, schemaName, tableName)) {
			if (!survivingKeys.has(key)) this.preOverlaySavepoints.delete(key);
		}
	}

	/**
	 * Rewrites a QuereusError raised directly by the overlay's own module so its message names
	 * the user's table instead of the internal `_overlay_<table>_<id>` staging table the error
	 * actually originates in — an internal name means nothing to the caller.
	 *
	 * Every point where an overlay's own error text can reach a user must route through here.
	 * There are two: the PRIMARY-KEY re-key arm's pre-flight `alterSchema(change, true)` dry
	 * run in {@link alterTable}, whose refusal is thrown verbatim, and
	 * {@link applyInPlaceOverlayChange}, which quotes the text into a foreign overlay's poison
	 * message and into {@link issuerOverlayDriftError}. Returns `e` so a `throw` site can wrap
	 * the call; the rewrite is in place, so the poison sites can ignore the return.
	 */
	private renameOverlayInError(e: unknown, overlaySchema: TableSchema | undefined, tableName: string): unknown {
		if (!(e instanceof QuereusError) || !overlaySchema || !e.message.includes(overlaySchema.name)) return e;
		// Rewritten in place, not reconstructed: a fresh `new QuereusError(...)` would flatten the
		// concrete subclass (ConstraintError and friends) to the base class, discard the original
		// stack, and — because the constructor appends `(at line …, column …)` when both are given
		// — duplicate that suffix onto a message that already carries it. The error was raised by
		// the call this catch wraps and is referenced nowhere else, so mutating it is safe.
		e.message = e.message.split(overlaySchema.name).join(tableName);
		return e;
	}

	/**
	 * The INTERNAL raised when the DDL-ISSUING connection's own overlay rejects the change the
	 * DDL just made (routed through {@link applyInPlaceOverlayChange} by the index paths and
	 * every ALTER TABLE forward).
	 *
	 * Unreachable by construction: the row source handed to the underlying (see
	 * {@link issuerEffectiveRows}) judged a superset of exactly these rows and accepted them,
	 * so a rejection here means validation and migration have drifted. Raise loudly — the
	 * alternative is the silent row loss these guards exist to end.
	 */
	private issuerOverlayDriftError(
		schemaName: string,
		tableName: string,
		ddlDescription: string,
		cause: QuereusError,
	): QuereusError {
		return new QuereusError(
			`Isolation layer: applying ${ddlDescription} to the issuing connection's overlay for `
			+ `'${schemaName}.${tableName}' raised: ${cause.message}. That DDL's validation pass already judged a `
			+ `superset of these rows and accepted them, so validation and migration have drifted.`,
			StatusCode.INTERNAL,
			cause,
		);
	}

	/**
	 * Builds the poison message stamped onto a foreign overlay whose staged rows cannot adopt
	 * a constraint another connection's DDL just declared (see
	 * {@link applyInPlaceOverlayChange}). Companion to {@link buildAlterPoisonMessage}, which
	 * covers the data conditions the pre-validation pass rejects before any overlay is touched;
	 * this one covers a UNIQUE (or any other) violation raised by the in-place adoption itself.
	 */
	private buildInPlaceAdoptPoisonMessage(schemaName: string, tableName: string, ddlDescription: string, cause: string): string {
		return `Another connection's ${ddlDescription} on '${schemaName}.${tableName}' declared a constraint this connection's `
			+ `uncommitted rows violate (${cause}); roll back this transaction.`;
	}

	/**
	 * Builds the poison message stamped onto this connection's own overlays when writing them into
	 * the underlying for an early commit failed part-way ({@link applyOverlaysForEarlyCommit}).
	 */
	private buildEarlyCommitPoisonMessage(cause: string): string {
		return `A schema change could not write this transaction's uncommitted rows to storage (${cause}); roll back this transaction.`;
	}

	/**
	 * Builds the poison message stamped onto a foreign overlay whose table was dropped out
	 * from under it (see {@link destroy}). Names the schema.table so the owning connection's
	 * eventual read/write/commit error is self-explanatory. Companion to
	 * {@link buildAlterPoisonMessage}: both poison sources raise the same
	 * `StatusCode.CONSTRAINT` and are told apart by their message, not their code.
	 */
	private buildDropPoisonMessage(schemaName: string, tableName: string): string {
		return `Table '${schemaName}.${tableName}' was dropped by another connection while this connection had uncommitted changes staged for it; roll back this transaction.`;
	}

	/**
	 * Closes all resources held by the underlying module (if it supports closeAll).
	 * Also clears connection overlay state.
	 */
	async closeAll(): Promise<void> {
		// Free every overlay's staging table before dropping the map. The default
		// MemoryTableModule overlay is discarded with this wrapper, but a host-injected
		// SHARED config.overlay would otherwise retain one dead entry per open overlay —
		// each state carries its own db so the release targets the right one.
		for (const state of this.connectionOverlays.values()) {
			await this.releaseOverlayTable(state);
		}
		this.connectionOverlays.clear();
		this.preOverlaySavepoints.clear();
		this.underlyingTables.clear();
		const underlyingWithClose = this.underlying as { closeAll?: () => Promise<void> };
		if (typeof underlyingWithClose.closeAll === 'function') {
			await underlyingWithClose.closeAll();
		}
	}

	/**
	 * The rows a row-validating DDL must judge for the connection owning `overlayState`
	 * (`IssuerRowSources`): what it can SEE — the underlying's committed rows merged with that
	 * overlay's staged writes — and what each of its open savepoints would restore — the same
	 * merge over the overlay's rows as they stood at that savepoint. Every stream is
	 * re-callable, as `EffectiveRowSource` requires.
	 *
	 * This is the seam the whole fix turns on: the underlying module validates row-content DDL
	 * (UNIQUE duplicate detection, collation-rekey collisions, convertibility, NULLs) against
	 * its OWN rows, which under isolation are the committed rows only. The transaction's pending
	 * rows live here, in the overlay, where the underlying cannot reach them — so we hand them
	 * down, and with them the frames a `rollback to savepoint` could reinstate, which the
	 * underlying judges for `BUSY` (its own committed rows are the whole-rollback state and it
	 * judges those itself). Savepoints taken before the overlay existed restore "no staged
	 * rows" — exactly the committed state — and contribute nothing here.
	 *
	 * `ddl` names the statement when it is row-validating, for the one refusal raised here: an
	 * overlay module without `VirtualTable.savepointRowSources` cannot report its frames, so a
	 * row-validating DDL under open savepoints is refused (BUSY) rather than judged over a
	 * state the wrapper cannot see. Undefined for a DDL that judges no rows.
	 *
	 * NOTE: each call re-materializes the overlay (or a frame of it) and re-scans the underlying.
	 * `alter column … set collate` calls once per UNIQUE constraint covering the altered column,
	 * per state, so a table with many such constraints under deep savepoints pays that many
	 * scans. If it ever shows up as slow, materialize each state's PK map once per DDL and share
	 * it across the calls.
	 */
	private effectiveRowsFor(
		db: Database,
		underlyingTable: VirtualTable,
		overlayState: ConnectionOverlayState,
		ddl: string | undefined,
		tableName: string,
	): IssuerRowSources {
		const { effective, savepointsByDepth } = this.overlayRowSources(db, underlyingTable, overlayState, ddl, tableName);
		const savepoints = [...new Set(savepointsByDepth)].filter((frame): frame is EffectiveRowSource => frame !== undefined);
		return { effective, savepoints };
	}

	/**
	 * {@link effectiveRowsFor}'s streams before it flattens them: the effective rows, and per open
	 * savepoint depth the merge over the overlay frame `rollback to` it would restore — undefined
	 * where that frame is the overlay's empty committed state, so the rollback restores the
	 * underlying's committed rows. Depths naming one frame share one stream.
	 */
	private overlayRowSources(
		db: Database,
		underlyingTable: VirtualTable,
		overlayState: ConnectionOverlayState,
		ddl: string | undefined,
		tableName: string,
	): { effective: EffectiveRowSource; savepointsByDepth: (EffectiveRowSource | undefined)[] } {
		const schema = underlyingTable.tableSchema;
		if (!schema) {
			throw new QuereusError('Isolation layer: underlying table has no schema', StatusCode.INTERNAL);
		}
		const pkIndices = schema.primaryKeyDefinition.map(pkDef => pkDef.index);
		const pkKeyOf = makePkKeySerializer(db, schema);
		const overlayTable = overlayState.overlayTable;
		const tombstoneColumn = this.tombstoneColumn;
		const mergedWith = (collect: () => Promise<OverlayEntry[]>): EffectiveRowSource =>
			() => iterateEffectiveRows(underlyingTable, collect, pkIndices, pkKeyOf);

		const effective = mergedWith(() => collectOverlayEntries(overlayTable, tombstoneColumn, pkIndices));
		if (!overlayTable.savepointRowSources) {
			if (ddl !== undefined && (db as DatabaseInternal).getActiveSavepointDepth() > 0) {
				throw rolledBackRowsWouldViolate(ddl, tableName);
			}
			return { effective, savepointsByDepth: [] };
		}
		const tombstoneIndex = resolveTombstoneIndex(overlayTable, tombstoneColumn);
		const merged = new Map<EffectiveRowSource, EffectiveRowSource>();
		const savepointsByDepth = overlayTable.savepointRowSources().map(frame => {
			if (!frame) return undefined;
			let source = merged.get(frame);
			if (!source) {
				source = mergedWith(() => collectEntriesFromRows(frame(), tombstoneIndex, pkIndices));
				merged.set(frame, source);
			}
			return source;
		});
		return { effective, savepointsByDepth };
	}

	/**
	 * `VirtualTableModule.restorableRowStates`, for the engine-judged row-validating DDL (the
	 * existing-row CHECK scan, and the foreign key orphan scan for both the child and the parent
	 * table, called from inside the underlying's `alterTable`). With nothing staged by the issuing
	 * connection the underlying holds whatever open work there is, so it answers (behind this layer, nothing: writes reach it only
	 * at commit). Otherwise the whole-transaction rollback restores the underlying's own rows —
	 * this layer stages every pending write, so they are the committed rows — and each open
	 * savepoint restores the same merge over the overlay as it stood then
	 * ({@link overlayRowSources}); a savepoint taken before the overlay had work restores the
	 * committed rows. An overlay module that cannot report its frames refuses under open
	 * savepoints, exactly as {@link effectiveRowsFor} does.
	 */
	async restorableRowStates(db: Database, schemaName: string, tableName: string, ddl: string): Promise<RestorableRowStates | undefined> {
		const overlayState = this.getConnectionOverlay(db, schemaName, tableName);
		if (!overlayState || overlayState.poison || !overlayState.hasChanges) {
			return this.underlying.restorableRowStates?.(db, schemaName, tableName, ddl);
		}
		const state = this.getUnderlyingState(schemaName, tableName);
		const transaction = this.committedRowsOf(state);
		if (!state || !transaction) {
			throw new QuereusError(`Isolation layer: underlying table '${schemaName}.${tableName}' cannot be scanned for its committed rows`, StatusCode.INTERNAL);
		}
		const { savepointsByDepth } = this.overlayRowSources(db, state.underlyingTable, overlayState, ddl, tableName);
		// `savepointRowSources` may stop short of the open depth (a missing entry restores the
		// committed rows); `RestorableRowStates.savepoints` owes one entry per depth.
		const depth = (db as DatabaseInternal).getActiveSavepointDepth();
		const savepoints = Array.from({ length: depth }, (_, i) => savepointsByDepth[i] ?? transaction);
		return { transaction, savepoints };
	}

	/**
	 * The row sources to hand a row-validating DDL on behalf of the connection issuing it, or
	 * undefined when that connection has nothing staged and the underlying's own rows already
	 * ARE its effective rows (and its own committed rows every state a rollback could restore).
	 *
	 * **Only the issuing connection's overlay feeds validation.** A foreign connection's
	 * overlay may hold rows that collide with the new constraint; that is its problem when it
	 * commits, exactly as an ordinary concurrent duplicate insert would be. A poisoned issuer
	 * overlay is likewise skipped — its rows are structurally stale, and the connection can
	 * only recover by rolling back.
	 *
	 * `ddl` — see {@link effectiveRowsFor}.
	 */
	private issuerEffectiveRows(
		db: Database,
		schemaName: string,
		tableName: string,
		underlyingTable: VirtualTable,
		ddl: string | undefined,
	): IssuerRowSources | undefined {
		const overlayState = this.getConnectionOverlay(db, schemaName, tableName);
		if (!overlayState || overlayState.poison || !overlayState.hasChanges) return undefined;
		return this.effectiveRowsFor(db, underlyingTable, overlayState, ddl, tableName);
	}

	/**
	 * The rows the underlying's OWN data-dependent DDL decisions read when
	 * {@link issuerEffectiveRows} hands it nothing: its committed rows. Behind this layer a
	 * connection's writes reach the underlying only at commit, so with nothing staged by the
	 * issuer the underlying's effective view IS the committed set — for both bundled
	 * underlyings (the memory table's DDL-connection view, the store's buffered-plus-committed
	 * scan). Used to mirror the `set not null` backfill gate the underlying will apply
	 * (`deriveAlterMigrationPlan`), which decides whether the committed keys move. Undefined
	 * when the underlying is not connected or cannot be scanned.
	 */
	private committedRowsOf(state: UnderlyingTableState | undefined): EffectiveRowSource | undefined {
		const table = state?.underlyingTable;
		if (!table?.query) return undefined;
		return () => table.query!(makeFullScanFilterInfo());
	}

	/**
	 * Creates an index on the underlying table, then hands the same index to every
	 * per-connection overlay so it (and, for a UNIQUE index, the constraint derived from it)
	 * is enforced for the rest of each open transaction.
	 *
	 * Two things the underlying cannot do for itself:
	 *
	 * 1. **Judge the right rows.** The issuing connection's pending rows are in its overlay,
	 *    invisible to the underlying, so a duplicate it staged would slip past the build and a
	 *    duplicate it deleted would spuriously reject it. {@link issuerEffectiveRows} supplies
	 *    the merged view; the underlying builds its physical structure from its own committed
	 *    rows, which is sound because every reader resolves an index entry back to its live row.
	 * 2. **Enforce the new constraint from the overlay's side.** An overlay built before the
	 *    index knows nothing of it. `IsolatedTable.findMergedUniqueConflict` still finds a
	 *    pending row colliding with another pending row, but only by scanning every staged
	 *    row: its overlay phase seeks the overlay's own copy of the index, which exists only
	 *    once forwarded, and the overlay's own UNIQUE enforcement needs that copy too.
	 *    Forwarding is also what gives a merged secondary-index scan later in the transaction
	 *    an overlay that can serve it.
	 *
	 * We use the stored table instance's createIndex() rather than the module-level method so
	 * that the MemoryTable's local tableSchema property stays in sync. That property is what
	 * ensureOverlay() reads when building the overlay schema.
	 *
	 * Assigned in the constructor only when the underlying module has the hook, so an
	 * underlying with no index support keeps the engine's own refusal ("Virtual table module
	 * 'm' for table 't' does not support CREATE INDEX", `SchemaManager.createIndex`). It used
	 * to be an unconditional method that returned silently in that case: the engine read the
	 * wrapper's presence as index support, dispatched, and the catalog gained a UNIQUE index
	 * nothing enforced — duplicates accepted, and a `distinct` later removed on the strength
	 * of it. See `WRAPPER_HOOK_POLICY` in `hook-policy.ts`.
	 */
	createIndex?: (
		db: Database,
		schemaName: string,
		tableName: string,
		indexSchema: IndexSchema,
		rows?: IssuerRowSources,
	) => Promise<void>;

	/** The body of {@link createIndex}. */
	private async createIndexAndForward(
		underlyingCreateIndex: NonNullable<VirtualTableModule<VirtualTable>['createIndex']>,
		db: Database,
		schemaName: string,
		tableName: string,
		indexSchema: IndexSchema,
		rows?: IssuerRowSources,
	): Promise<void> {
		const state = this.getUnderlyingState(schemaName, tableName);
		// An outer wrapper's row sources, if any, already name the rows; otherwise build our
		// own from the issuing connection's overlay. Only a UNIQUE index judges rows.
		const ddl = indexSchema.unique ? `create unique index ${indexSchema.name}` : undefined;
		const rowSource = rows ?? (state ? this.issuerEffectiveRows(db, schemaName, tableName, state.underlyingTable, ddl) : undefined);

		if (state?.underlyingTable.createIndex) {
			// Instance-level createIndex keeps MemoryTable.tableSchema fresh
			await state.underlyingTable.createIndex(indexSchema, rowSource);
		} else {
			await underlyingCreateIndex.call(this.underlying, db, schemaName, tableName, indexSchema, rowSource);
		}
		if (!state) return;

		// Take the index back off the underlying's refreshed schema rather than reusing the
		// caller's object: that is the canonical post-create form (resolved column indices,
		// any normalization the underlying applied), and the overlay's copy is derived from it.
		const { schema: updatedSchema, index: created } =
			this.assertIndexPresent(state.underlyingTable, schemaName, tableName, indexSchema.name);
		await this.applyIndexChangeToOverlays(
			db, schemaName, tableName, `create index '${indexSchema.name}'`,
			overlayState => this.createOverlayIndex(overlayState, updatedSchema.name, created),
		);
	}

	/**
	 * Adds one index to an already-open overlay, in the overlay's own flavor (predicate
	 * narrowed to live rows and rescoped onto the overlay's table name — see
	 * {@link createOverlayIndexSchema}).
	 *
	 * A UNIQUE index the overlay's staged rows violate raises `CONSTRAINT` out of
	 * `MemoryTableManager.createIndex`'s pre-validation pass, which
	 * {@link applyIndexChangeToOverlays} routes to INTERNAL (issuer) or poison (foreign).
	 * The pass runs before any mutation, so a rejected overlay is left exactly as it was.
	 *
	 * No-ops when the overlay module has no index support, or when the overlay already
	 * carries an index of that name (an overlay built after the underlying's create already
	 * copied it in through {@link createOverlaySchema}).
	 */
	private async createOverlayIndex(
		overlayState: ConnectionOverlayState,
		baseName: string,
		indexSchema: IndexSchema,
	): Promise<void> {
		const overlayTable = overlayState.overlayTable;
		const overlaySchema = overlayTable.tableSchema;
		if (!overlayTable.createIndex || !overlaySchema) return;
		if (this.schemaHasIndex(overlaySchema, indexSchema.name)) return;
		await overlayTable.createIndex(this.createOverlayIndexSchema(indexSchema, baseName, overlaySchema.name));
	}

	/**
	 * Reads back the underlying table instance's post-`createIndex` schema plus the entry it now
	 * carries for the new index — the canonical post-create form each overlay's copy is derived
	 * from ({@link createOverlayIndex}).
	 *
	 * Both bundled underlyings refresh the instance's cached `tableSchema` (memory through
	 * `MemoryTable.createIndex`, the store through `StoreTable.updateSchema`). A third-party
	 * underlying that refreshed only its module-level schema would leave every overlay without
	 * the index — silently re-opening the very hole `createIndex`'s forward exists to close — so
	 * assert rather than assume.
	 */
	private assertIndexPresent(
		underlyingTable: VirtualTable,
		schemaName: string,
		tableName: string,
		indexName: string,
	): { schema: TableSchema; index: IndexSchema } {
		const schema = underlyingTable.tableSchema;
		const index = schema && this.findSchemaIndex(schema, indexName);
		if (!schema || !index) {
			throw new QuereusError(
				`Isolation layer: underlying table '${schemaName}.${tableName}' did not refresh its cached tableSchema after `
				+ `creating index '${indexName}'. The per-connection overlays cannot adopt an index the underlying does not `
				+ `report; the underlying module must refresh VirtualTable.tableSchema in createIndex.`,
				StatusCode.INTERNAL,
			);
		}
		return { schema, index };
	}

	/** `schema`'s index named `indexName` (case-insensitively), if it declares one. */
	private findSchemaIndex(schema: TableSchema, indexName: string): IndexSchema | undefined {
		const lower = indexName.toLowerCase();
		return schema.indexes?.find(idx => idx.name.toLowerCase() === lower);
	}

	/** Case-insensitive "does `schema` declare an index named `indexName`". Part of {@link AlterMigrationHost}. */
	schemaHasIndex(schema: TableSchema, indexName: string): boolean {
		return this.findSchemaIndex(schema, indexName) !== undefined;
	}

	/**
	 * Drops an index on the underlying table, then drops it from every per-connection overlay.
	 *
	 * Mirrors createIndex: when the underlying VirtualTable exposes an
	 * instance-level dropIndex (e.g. MemoryTable, which forwards to its manager
	 * so MemoryTable.tableSchema stays fresh), prefer that. Otherwise fall back
	 * to the module-level dropIndex (e.g. StoreModule, which refreshes the
	 * StoreTable's cached tableSchema and tears down the index store).
	 *
	 * Mirrors createIndex's presence too, assigned in the constructor only when the underlying
	 * module has the hook. The outcome was already equal to bare — the engine drops the index
	 * from the catalog itself and the old unconditional method returned silently rather than
	 * dropping from the overlays alone (which would leave each overlay enforcing LESS than the
	 * base it flushes into) — so this conversion is for uniformity, not a behavior fix. See
	 * `WRAPPER_HOOK_POLICY` in `hook-policy.ts`.
	 */
	dropIndex?: (
		db: Database,
		schemaName: string,
		tableName: string,
		indexName: string
	) => Promise<void>;

	/** The body of {@link dropIndex}. */
	private async dropIndexAndForward(
		underlyingDropIndex: NonNullable<VirtualTableModule<VirtualTable>['dropIndex']>,
		db: Database,
		schemaName: string,
		tableName: string,
		indexName: string
	): Promise<void> {
		const state = this.getUnderlyingState(schemaName, tableName);
		if (state?.underlyingTable.dropIndex) {
			await state.underlyingTable.dropIndex(indexName);
		} else {
			await underlyingDropIndex.call(this.underlying, db, schemaName, tableName, indexName);
		}

		await this.applyIndexChangeToOverlays(
			db, schemaName, tableName, `drop index '${indexName}'`,
			overlayState => this.dropOverlayIndex(overlayState, indexName),
		);
	}

	/**
	 * Drops one index (and the UNIQUE constraint derived from it) from an already-open
	 * overlay. No-ops when the overlay module has no index support, or when the overlay never
	 * carried the index.
	 */
	private async dropOverlayIndex(overlayState: ConnectionOverlayState, indexName: string): Promise<void> {
		const overlayTable = overlayState.overlayTable;
		const overlaySchema = overlayTable.tableSchema;
		if (!overlayTable.dropIndex || !overlaySchema) return;
		if (!this.schemaHasIndex(overlaySchema, indexName)) return;
		await overlayTable.dropIndex(indexName);
	}

	/**
	 * Applies an index change (CREATE INDEX or DROP INDEX) IN PLACE to every non-poisoned
	 * per-connection overlay of one table.
	 *
	 * In place, not by rebuild. Both paths used to discard the overlay and copy its staged
	 * rows into a fresh `MemoryTable`, which silently destroyed the overlay's savepoint chain:
	 * the copy's first write lazily registers the new overlay's connection, and
	 * `Database.registerConnection` replays `begin()` plus the whole active savepoint stack
	 * BEFORE the copy runs — so every copied row landed ABOVE the replayed savepoint and the
	 * next `rollback to savepoint` discarded rows staged long before that savepoint was taken
	 * (`bug-isolation-index-ddl-rebuild-drops-savepoint-writes`).
	 *
	 * The rebuild was originally forced by a memory-module limitation — an open write
	 * `TransactionLayer` froze its schema at creation, so a bare `overlay.dropIndex` left the
	 * synthesized UNIQUE constraint firing inside the layer. `TransactionLayer.adoptSchema`
	 * now has both an additive and a removal branch, and `MemoryTableManager` calls it for
	 * both index directions, so an open layer adopts the change with its savepoint snapshots
	 * intact.
	 *
	 * CONSTRAINT is routed by who owns the overlay via {@link applyInPlaceOverlayChange},
	 * shared with every ALTER TABLE forward.
	 *
	 * A poisoned overlay is skipped: it holds rows in a pre-ALTER column layout and its owner
	 * must roll back regardless, so there is nothing to keep enforcing for it.
	 */
	private async applyIndexChangeToOverlays(
		db: Database,
		schemaName: string,
		tableName: string,
		ddlDescription: string,
		apply: (overlayState: ConnectionOverlayState) => Promise<void>,
	): Promise<void> {
		const ownKey = this.makeConnectionOverlayKey(db, schemaName, tableName);
		for (const key of this.connectionScopedKeys(this.connectionOverlays, schemaName, tableName)) {
			const overlayState = this.connectionOverlays.get(key)!;
			if (overlayState.poison) continue;
			await this.applyInPlaceOverlayChange(
				key === ownKey, overlayState, schemaName, tableName, ddlDescription,
				() => apply(overlayState),
			);
		}
	}

	/**
	 * Applies one in-place DDL mutation to a single overlay, routing a CONSTRAINT failure
	 * by who owns the overlay: the issuer's own overlay → INTERNAL (its rows were already
	 * judged by the DDL's own validation pass, so a rejection here means validation and
	 * migration have drifted — {@link issuerOverlayDriftError}); a foreign overlay →
	 * poison and leave it untouched so its owner errors and rolls back
	 * ({@link buildInPlaceAdoptPoisonMessage}). Any non-CONSTRAINT failure is a layer-invariant
	 * violation, not a data condition, and rethrows for everyone.
	 *
	 * Shared by the index paths ({@link applyIndexChangeToOverlays}) and the ALTER TABLE
	 * column-shape forwards ({@link alterTable}), so the two cannot drift on error routing.
	 */
	private async applyInPlaceOverlayChange(
		isIssuer: boolean,
		overlayState: ConnectionOverlayState,
		schemaName: string,
		tableName: string,
		ddlDescription: string,
		apply: () => Promise<void>,
	): Promise<void> {
		try {
			await apply();
		} catch (e) {
			// NOTE: a rethrow here abandons the rest of the caller's overlay walk, and the DDL has
			// already landed on the shared underlying — so overlays not yet visited neither adopt
			// the change nor get poisoned. Safe today: every rethrown source is a layer-invariant
			// violation (INTERNAL), which no overlay could have satisfied anyway. The two
			// per-overlay DATA conditions — CONSTRAINT, and the BUSY the overlay module's own
			// primary-key re-key representability check raises — are routed below instead.
			if (!(e instanceof QuereusError) || (e.code !== StatusCode.CONSTRAINT && e.code !== StatusCode.BUSY)) throw e;
			// Both routings below surface this error's text to a user — quoted into the poison
			// message, or rethrown — and it was raised BY the overlay, so it names the overlay's
			// staging table. Rename before either reads it.
			this.renameOverlayInError(e, overlayState.overlayTable.tableSchema, tableName);
			if (isIssuer) {
				// A BUSY out of the issuer's own overlay is a representability refusal its
				// validation pass never claimed to judge — not drift. The tier-2 pre-flight
				// surfaces it before the underlying mutates for the bundled overlay module, so
				// this rethrow is reachable only through a host-injected overlay module.
				if (e.code === StatusCode.BUSY) throw e;
				throw this.issuerOverlayDriftError(schemaName, tableName, ddlDescription, e);
			}
			// NOTE: preparation the failed `apply()` already performed is NOT undone here — the
			// PK-re-key arm drops collapsed deletion markers before forwarding the re-key
			// (`dropCollapsedPkRekeyMarkers`), and a refusal after that leaves them dropped.
			// Inert while poison is terminal: the only exit is a rollback that discards the
			// overlay whole. If poison ever becomes recoverable, this overlay must be restored
			// the way the issuer's is (`reinsertPkRekeyMarkers`) before it can be un-poisoned.
			overlayState.poison = { message: this.buildInPlaceAdoptPoisonMessage(schemaName, tableName, ddlDescription, e.message) };
		}
	}

	/**
	 * Delegates ALTER TABLE to the underlying module and carries any per-connection
	 * overlays to the post-alter schema without discarding staged rows.
	 *
	 * The migration machinery itself — deriving the per-change-type constants, dry-running
	 * one overlay against them, and reshaping it forward — lives in `alter-migration.ts`;
	 * this method owns the surrounding lifecycle. Every change type but one forwards to each
	 * overlay IN PLACE via {@link migrateOverlayForward} — through the overlay's own
	 * `alterSchema` / `createIndex` / ordinary writes — so the overlay's layer chain and
	 * savepoint snapshots survive the ALTER and `rollback to savepoint` keeps
	 * distinguishing rows staged before the savepoint from rows staged after it (see
	 * {@link applyIndexChangeToOverlays} for why the old rebuild — copying staged rows
	 * into a fresh staging table — destroyed that distinction).
	 *
	 * ALTER PRIMARY KEY is the exception: no overlay can follow it (its layer trees are keyed
	 * by the old primary key), so the issuer with staged rows is rejected before the underlying
	 * mutates, a foreign overlay with staged rows is poisoned, and a clean overlay is swapped
	 * for a fresh staging table ({@link replaceOverlayForPrimaryKeyChange}).
	 *
	 * **Atomicity guarantee.** DDL through Quereus is not transaction-scoped and the
	 * underlying (shared, committed) base auto-commits its mutation immediately —
	 * there is no frame to unwind, and `dropColumn` / type-converting `alterColumn`
	 * are lossy and not invertible, so "revert the underlying on overlay-migration
	 * failure" is not viable. Instead this method **pre-validates** every affected
	 * overlay's migration (the per-row NOT NULL check, the per-value retype conversion, and
	 * the tombstone-present guard) BEFORE calling `underlying.alterTable`. A rejection therefore fires while the
	 * underlying, the schema catalog, and every overlay are still untouched, so the
	 * ALTER either fails clean or fully applies — base/catalog can no longer diverge.
	 * This mirrors the engine's pre-mutation `validateNotNullBackfill` in
	 * `runtime/emit/alter-table.ts`.
	 *
	 * **Row-content validation.** The row-validating arms (`add constraint … unique`,
	 * `alter column … set collate` / `set not null` on a key member) judge the ISSUING
	 * connection's effective rows, not the underlying's committed ones — see
	 * {@link issuerEffectiveRows}. The underlying runs that check before it mutates anything,
	 * so the atomic-abort guarantee above still holds.
	 *
	 * Assigned in the constructor only when the underlying module has the hook. Absence of
	 * `alterTable` is a rich engine-side contract, not one blanket refusal: a catalog-only
	 * `rename column`, an engine-validated `add constraint … check`, a primary-key change by
	 * shadow-table rebuild, and a sited `UNSUPPORTED` for every other arm. This method used
	 * to be unconditional and raised its own `UNSUPPORTED` for EVERY arm, so a wrapped
	 * backend without the hook refused two statements that succeed bare and worded the rest
	 * differently. Several engine sites also read presence without ever calling the hook
	 * (`assertModuleCanRebuild`, `refuseCertainRebuild`, the `add constraint` pre-flight,
	 * `stale-catalog-guard.ts`, materialized-view maintenance), which no throw can reach.
	 * See `WRAPPER_HOOK_POLICY` in `hook-policy.ts`.
	 */
	alterTable?: (
		db: Database,
		schemaName: string,
		tableName: string,
		change: SchemaChangeInfo,
		rows?: IssuerRowSources,
	) => Promise<TableSchema>;

	/** The body of {@link alterTable}. */
	private async alterTableAndOverlays(
		underlyingAlterTable: NonNullable<VirtualTableModule<VirtualTable>['alterTable']>,
		db: Database,
		schemaName: string,
		tableName: string,
		change: SchemaChangeInfo,
		rows?: IssuerRowSources,
	): Promise<TableSchema> {
		// Partition affected overlays into the ISSUER's own (the connection that issued
		// the ALTER) and FOREIGN ones (other open connections). The issuer staged both
		// the data and the DDL, so its own un-backfillable overlay aborts the ALTER up
		// front (atomic); a foreign un-backfillable overlay must not — it is poisoned and
		// left for its owning connection to error on, while the issuer's ALTER proceeds.
		// Already-poisoned overlays (own or foreign) are skipped entirely: they hold rows
		// from before an earlier ALTER, stay poisoned, and must not be re-read/migrated.
		const ownKey = this.makeConnectionOverlayKey(db, schemaName, tableName);
		let ownEntry: [string, ConnectionOverlayState] | undefined;
		const foreign: [string, ConnectionOverlayState][] = [];
		for (const key of this.connectionScopedKeys(this.connectionOverlays, schemaName, tableName)) {
			const state = this.connectionOverlays.get(key)!;
			// An already-poisoned overlay (from an earlier ALTER) holds pre-alter rows and must
			// never be re-read or migrated — checked BEFORE the ownKey split so the poisoned
			// connection's OWN later ALTER cannot route its overlay through migration, which
			// would silently clear the poison and rebuild a layout-mismatched overlay. A
			// poisoned connection recovers only by rolling back, regardless of who issues the ALTER.
			if (state.poison) continue;
			if (key === ownKey) {
				ownEntry = [key, state];
			} else {
				foreign.push([key, state]);
			}
		}

		// Overlays we will actually migrate forward (issuer-own first). The setNotNull /
		// setDataType contexts below are probed from one of these, never from a skipped
		// poisoned overlay whose schema may be a stale pre-alter layout.
		const toMigrate = ownEntry ? [ownEntry, ...foreign] : foreign;

		// ALTER PRIMARY KEY cannot be carried by any overlay: the staging table's layer
		// trees are keyed by the OLD primary key, and a staged tombstone identifies the row
		// it deletes BY that key — under a new key its identity columns may be placeholder
		// NULLs. (The memory overlay module can now re-key its OWN trees in place, but that
		// does not repair the tombstone representation, so the refusal stands.) When the
		// ISSUER's own transaction has staged rows, reject up front —
		// before the underlying mutates — so the ALTER fails atomically rather than
		// stranding rows it cannot re-key. Foreign overlays with staged rows are poisoned
		// after the underlying applies, and clean overlays are swapped for a fresh staging
		// table (see replaceOverlayForPrimaryKeyChange).
		//
		// BUSY, not UNSUPPORTED: this is retryable pending state, not a missing capability.
		// The engine treats an UNSUPPORTED `alterTable` refusal as "use the shadow-table
		// rebuild fallback" (see runAlterPrimaryKey in runtime/emit/alter-table.ts), which
		// copies committed rows only — it would silently drop this transaction's staged
		// writes. See docs/module-authoring-schema-changes.md § alterPrimaryKey.
		//
		// NOTE: an already-poisoned own overlay leaves `ownEntry` undefined (skipped above), so this
		// refusal never fires for it — harmless while poison is terminal (rollback is the only exit,
		// and it discards those old-key rows). If poison ever becomes recoverable, this check has to
		// consult the poisoned own overlay too.
		if (change.type === 'alterPrimaryKey' && ownEntry?.[1].hasChanges) {
			throw new QuereusError(
				`Cannot alter the primary key of '${schemaName}.${tableName}' while this transaction has uncommitted changes staged for it; commit or roll back first.`,
				StatusCode.BUSY,
			);
		}

		assertColumnNameNotPrivate(this, schemaName, tableName, change);

		const underlyingState = this.getUnderlyingState(schemaName, tableName);

		// Hand the underlying the issuer's effective rows and savepoint states so its own
		// row-content checks (`add constraint … unique`, `alter column … set collate` / `set data
		// type` / `set not null`) see the transaction's pending rows, skip the ones it has deleted
		// for legality, and refuse (BUSY) when a rollback would restore a violation. An outer
		// wrapper's sources win if supplied. Built before the migration plan, which reads the
		// effective stream to learn whether a `set not null` backfill will move the committed keys.
		let rowSource = rows ?? (underlyingState
			? this.issuerEffectiveRows(db, schemaName, tableName, underlyingState.underlyingTable, describeRowValidatingAlter(change))
			: undefined);

		// Precompute every per-change-type migration constant, from the PRE-alter schema — so the
		// whole plan is valid here, before the underlying is mutated, and the same plan drives the
		// post-mutation migration. The attribute arms read a to-be-migrated overlay's schema, never
		// a skipped poisoned overlay's (possibly stale pre-alter) one. The plan is also told which
		// rows the underlying's own data-dependent decisions will read — the issuer's effective rows
		// when it has staged work, else the committed set, plus the committed set the underlying
		// also backfills — so the `set not null` re-key arm gates exactly as the underlying's
		// backfill does.
		const committedRows = this.committedRowsOf(underlyingState);
		const migration = await deriveAlterMigrationPlan(change, db, tableName, toMigrate, rowSource?.effective ?? committedRows, committedRows);

		// Tier 2: validate the ISSUER's own overlay BEFORE mutating the shared underlying.
		// Any throw here (CONSTRAINT backfill, MISMATCH conversion, or INTERNAL tombstone guard)
		// propagates while underlying + catalog + every overlay are still untouched — the companion
		// ticket's atomic-abort guarantee, preserved unchanged for the issuer.
		if (ownEntry) {
			await validateOverlayMigration(this, ownEntry[1], migration);
		}

		// Tier 2, PRIMARY-KEY re-key arm forwarded through the overlay's `alterSchema` (`set
		// collate`): that call is itself fallible — its module re-validates the re-key against
		// the overlay's layer chain (e.g. the memory module's representability BUSY when a
		// savepoint could restore rows that collide under the new collation) — and it runs in
		// the migrate step, AFTER the underlying has irreversibly re-keyed. So dry-run it here,
		// against the exact state the migrate step will see: drop the collapsed markers first
		// (saving them), pre-flight the overlay's `alterSchema` in validate-only mode, and on ANY
		// later refusal — the pre-flight's or the underlying's — reinsert the markers and rethrow
		// with everything net-untouched. The `set not null` re-key never comes here: it reaches
		// the overlay through ordinary writes (nothing to pre-flight), and its marker drop runs
		// in the migrate step only — see `PkRekeyContext.forwardedViaAlterSchema`.
		//
		// The drops happen BEFORE `underlying.alterTable`, and a dropped marker un-shadows the
		// committed row it deletes in `issuerEffectiveRows`'s merged stream — so the effective
		// rows are SNAPSHOTTED first, and the underlying judges the pre-drop view.
		if (migration.pkRekey?.forwardedViaAlterSchema && ownEntry && ownEntry[1].hasChanges && ownEntry[1].overlayTable.alterSchema) {
			const ownOverlayState = ownEntry[1];
			const pkRekeyCtx = migration.pkRekey;
			const plan = await planPkRekeyMarkerDrops(this, ownOverlayState, pkRekeyCtx);
			if (plan.length > 0) {
				if (rowSource) {
					// NOTE: materializes the issuer's whole effective row set for this one ALTER.
					// The underlying's own re-key probe already holds every row it sees (see
					// MemoryTableManager.makePrimaryKeyProbe's NOTE), so this does not change the
					// peak's order of magnitude. The savepoint states need no snapshot: the drops
					// land in the overlay's current frame, and each state reads an immutable one.
					const snapshot: Row[] = [];
					for await (const row of rowSource.effective()) snapshot.push(row);
					rowSource = { effective: () => (async function* () { yield* snapshot; })(), savepoints: rowSource.savepoints };
				}
				this.withheldMarkers.set(ownOverlayState, plan);
				await applyPkRekeyMarkerDrops(ownOverlayState, pkRekeyCtx, plan);
			}
			try {
				// NOTE: unenforced contract — an overlay module that ignores `validateOnly` (see
				// VirtualTable.alterSchema / IsolationModuleConfig.overlay) applies the re-key
				// here for real, and a later refusal would then reinsert the markers into an
				// already-re-keyed overlay. If host-injected overlay modules ever become common,
				// gate this call on a module capability rather than on the documented contract.
				await ownOverlayState.overlayTable.alterSchema!(change, true);
			} catch (e) {
				await this.restoreWithheldMarkers(ownOverlayState);
				throw this.renameOverlayInError(e, ownOverlayState.overlayTable.tableSchema, tableName);
			}
		}

		let updated: TableSchema;
		try {
			updated = await underlyingAlterTable.call(this.underlying, db, schemaName, tableName, change, rowSource);
		} catch (e) {
			if (ownEntry) await this.restoreWithheldMarkers(ownEntry[1]);
			throw e;
		}
		// The re-key has landed: the markers it collapsed stay dropped.
		if (ownEntry) this.withheldMarkers.delete(ownEntry[1]);

		// The cached underlying VirtualTable's `tableSchema` is a construction-time
		// snapshot (e.g. MemoryTable.tableSchema); module-level alterTable rotates the
		// underlying manager's schema but not this instance's field. Refresh it so a
		// freshly-connected IsolatedTable's merged-view UNIQUE check (which reads
		// this.tableSchema.uniqueConstraints / per-column collation) sees the post-alter
		// constraint set. Mirrors the implicit instance refresh dropIndex already gets.
		if (underlyingState) underlyingState.underlyingTable.tableSchema = updated;

		const ddlDescription = `alter table (${change.type})`;

		// Carry one overlay to the post-alter schema. ALTER PRIMARY KEY swaps the overlay
		// outright; every other change type adopts IN PLACE via `alter-migration.ts`, so the
		// overlay's layer chain and savepoint snapshots stay intact. The `const` re-capture
		// pins the narrowed (non-PK) change type for the apply closure.
		const migrateOverlay = async (key: string, state: ConnectionOverlayState, isIssuer: boolean): Promise<void> => {
			if (change.type === 'alterPrimaryKey') {
				await this.replaceOverlayForPrimaryKeyChange(key, state, isIssuer, schemaName, tableName, updated, change);
				return;
			}
			const inPlaceChange = change;
			await this.applyInPlaceOverlayChange(
				isIssuer, state, schemaName, tableName, ddlDescription,
				() => migrateOverlayForward(this, state, inPlaceChange, migration, updated),
			);
		};

		// Migrate the issuer's own overlay (already validated above). Its NOT NULL /
		// tombstone throw sites are unreachable after pre-validation; so is a UNIQUE
		// rejection, which `rowSource` already judged — the CONSTRAINT routing raises
		// INTERNAL if one fires anyway rather than dropping the row. A `restoring` add is
		// not judged, so it can fire there: see `installOverlayUniqueConstraint`.
		//
		// Not if the underlying committed early: its rows are then the underlying's
		// ({@link applyOverlaysForEarlyCommit}), altered with the rest, and the overlay is gone.
		if (ownEntry && this.connectionOverlays.get(ownKey) === ownEntry[1]) {
			await migrateOverlay(ownEntry[0], ownEntry[1], true);
		}

		// Tier 3: per FOREIGN overlay, validate then migrate — but a per-row NOT NULL
		// (CONSTRAINT) failure poisons that one overlay instead of aborting the issuer's
		// ALTER, as does a UNIQUE the migration itself raises (its staged rows may violate a
		// constraint the issuer just declared), an unconvertible staged value under a retype
		// (MISMATCH), and a savepoint frame the migration could not carry (BUSY — the same
		// routing `applyInPlaceOverlayChange` gives the overlay module's own BUSY). Those are
		// data conditions of ONE connection's uncommitted rows, and the underlying has already
		// been mutated by this point, so rethrowing any of them would abort the issuer's ALTER
		// after the fact — exactly the divergence this tiering exists to prevent. An INTERNAL
		// failure (e.g. missing tombstone column) is a layer-invariant violation, not a data
		// condition, so it rethrows loud for everyone. Both phases run per overlay, so one bad
		// foreign overlay poisons only itself; healthy peers still migrate.
		for (const [key, oldState] of foreign) {
			try {
				await validateOverlayMigration(this, oldState, migration);
			} catch (e) {
				if (e instanceof QuereusError && (e.code === StatusCode.CONSTRAINT || e.code === StatusCode.MISMATCH || e.code === StatusCode.BUSY)) {
					oldState.poison = { message: buildAlterPoisonMessage(schemaName, tableName, change) };
					continue; // poisoned — do NOT migrate; leave pre-alter rows in place
				}
				throw e;
			}
			await migrateOverlay(key, oldState, false);
		}

		return updated;
	}

	/**
	 * Renames a table through the isolation layer.
	 *
	 * Forwards to the underlying module so it can re-key its handles and move any physical
	 * storage, then runs {@link adoptRename} so subsequent connect() calls under the new name
	 * find the existing underlying state and any in-flight per-connection overlays.
	 *
	 * Done in this order so a failure in the underlying rename leaves our internal maps
	 * untouched (the engine will not update the schema catalog if this method throws).
	 *
	 * Assigned in the constructor only when the underlying module has the hook, because the
	 * engine reads its presence as "this module can rename a table" and refuses an
	 * `alter primary key` rebuild without it (`assertModuleCanRebuild`) — the rebuild ends by
	 * renaming a shadow table over the original. It used to be an unconditional method, so a
	 * wrapped backend that cannot rename passed that check, the rebuild reported success, and
	 * the next read of the table failed to connect. Hiding it is only half the conversion: the
	 * engine performs a catalog-only rename when the hook is absent, which for a backend that
	 * does not file storage by table name is a real, working rename, so the bookkeeping moves
	 * to {@link finalizeRename} in that case. See `WRAPPER_HOOK_POLICY` in `hook-policy.ts`.
	 */
	renameTable?: (
		db: Database,
		schemaName: string,
		oldName: string,
		newName: string,
		ddl?: string,
	) => Promise<void>;

	/** The body of {@link renameTable}. */
	private async renameTableAndAdopt(
		underlyingRenameTable: NonNullable<VirtualTableModule<VirtualTable>['renameTable']>,
		db: Database,
		schemaName: string,
		oldName: string,
		newName: string,
		ddl?: string,
	): Promise<void> {
		// Read the catalog entry BEFORE anything mutates: `runtime/emit/alter-table.ts`
		// calls this hook ahead of the catalog swap, so the table is still registered
		// under `oldName` here. It carries the vtab module name / args that
		// `reconnectUnderlyingAfterRename` needs — the hook's own signature has neither.
		const preRenameSchema = db.schemaManager.getTable(schemaName, oldName);

		// `ddl` forwarded verbatim (like alterTable's `change`): the underlying module's
		// emit-iff-`ddl` rule must see the engine's marking, not this overlay's.
		await underlyingRenameTable.call(this.underlying, db, schemaName, oldName, newName, ddl);

		await this.adoptRename(db, schemaName, oldName, newName, preRenameSchema);
	}

	/**
	 * Moves this wrapper's own name-keyed state from `oldName` to `newName`: the cached
	 * underlying handle and every connection's staged overlay. `templateSchema` is the catalog
	 * entry {@link reconnectUnderlyingAfterRename} rebuilds the underlying from — the
	 * PRE-rename entry on the {@link renameTable} route (the catalog has not swapped yet) and
	 * the POST-rename one on the {@link finalizeRename} route (it has).
	 *
	 * Exactly one of those two hooks calls this for any given rename: `renameTable` when the
	 * underlying has that hook, `finalizeRename` when it does not.
	 *
	 * **Why the underlying is re-connected, not re-keyed.** A rename mid-transaction
	 * moves any staged overlay onto the new name, and `commitConnectionOverlays`
	 * resolves an overlay's underlying by that name. Simply re-keying
	 * `underlyingTables` old→new would be cheaper, but the cached `VirtualTable` may
	 * be dead: `StoreModule.renameTable` closes and re-opens the store, so the stale
	 * handle yields "store is closed". So we evict it and, when an overlay was
	 * carried onto the new name, immediately connect a fresh underlying under that
	 * name — otherwise the transaction commits against a table that is in neither
	 * map, and the overlay's rows vanish (see {@link commitConnectionOverlays}'s
	 * invariant). With no overlay carried over there is nothing to flush, so the
	 * eviction alone is enough and the next `connect()` re-resolves lazily.
	 */
	private async adoptRename(
		db: Database,
		schemaName: string,
		oldName: string,
		newName: string,
		templateSchema: TableSchema | undefined,
	): Promise<void> {
		// Drop our cached underlying VirtualTable for the old name. It may have
		// been disconnected by the underlying module (e.g. StoreModule closes
		// and re-opens stores during rename), so reusing it would yield "store
		// is closed" errors.
		this.removeUnderlyingState(schemaName, oldName);

		// Re-key per-connection overlay state, preserving the connection-id prefix so
		// overlays created earlier in an open transaction remain visible under the new
		// name — the commit flush resolves an overlay's underlying by current name.
		const movedOverlays = this.rekeyConnectionScopedMap(this.connectionOverlays, schemaName, oldName, newName);

		// `preOverlaySavepoints` is deliberately NOT re-keyed. The set's own maintainers —
		// the savepoint/commit/rollback callbacks on the already-registered
		// IsolatedConnection — resolve the name the IsolatedTable was constructed with,
		// which stays `oldName` for the life of the transaction. Moving the set to
		// `newName` would strand it: the old-name instance clears a key that no longer
		// exists and the moved set survives into the next transaction, where a matching
		// `rollback to savepoint` depth would wrongly discard the whole overlay.
		// Nothing needs carrying over: the first statement after the rename connects a
		// fresh IsolatedTable under `newName`, whose ensureConnection() registers a new
		// IsolatedConnection, and `Database.registerConnection` replays the active
		// savepoint stack onto it. If no overlay was carried across, that replay rebuilds
		// the depth set under the new name from scratch; if one was, the replay adds
		// nothing (the depths no longer pre-date an overlay) and the overlay's own
		// registered connection already holds a snapshot per active depth, taken when
		// `ensureOverlay` pre-registered it.

		if (movedOverlays > 0) {
			await this.reconnectUnderlyingAfterRename(db, schemaName, newName, templateSchema);
		}
	}

	/**
	 * Forward the engine's post-propagation rename finalize to the underlying (see
	 * {@link renameTable} for the two-phase split). The underlying (e.g. `StoreModule`)
	 * uses it to drop the old name's catalog entry only after the cross-table rewrites
	 * `propagateTableRename` enqueued are durable. `IsolationModule` owns no persistent
	 * catalog of its own, so for an underlying WITH `renameTable` it simply delegates — that
	 * route already evicted every old-name state.
	 *
	 * For an underlying WITHOUT `renameTable` this is instead where the wrapper's own
	 * bookkeeping runs: the wrapper hides the hook too, the engine performs a catalog-only
	 * rename, and this is the only rename hook it calls. Always present, since the engine calls
	 * it for every rename and no site reads its presence as a capability — so being defined
	 * here says nothing about the underlying either way.
	 */
	async finalizeRename(
		db: Database,
		schemaName: string,
		oldName: string,
		newName: string,
	): Promise<void> {
		// Branch on OUR OWN hook, not the underlying's: the engine decided which route it took by
		// testing exactly this property, so reading it back is what makes "exactly one route runs
		// the bookkeeping" true by construction rather than by two reads agreeing. (An underlying
		// that gains or loses `renameTable` after this wrapper's constructor ran would otherwise
		// make them disagree, and the failure is silent — both routes, or neither.)
		if (!this.renameTable) {
			// The engine has already swapped the catalog, so the entry carrying the vtab module
			// name and args a reconnect needs is the one under `newName`.
			//
			// NOTE: on this route the wrapper's name-keyed state follows the rename only here,
			// after the engine has swapped the catalog and run its dependent propagation — so for
			// that window the catalog says `newName` while our maps still say `oldName`. Two
			// things would make the window matter, and the fix for both is the same: move this
			// bookkeeping earlier, which needs the engine to call a hook right after the catalog
			// swap. (1) Propagation reads no rows of the renamed table today; if it ever does —
			// re-validating a constraint against it, say — a transaction's staged rows are
			// invisible to that read. (2) A throw inside the window (`propagateTableRename`'s
			// per-schema pass is unguarded, and the maintained-table re-key raises INTERNAL of
			// its own) skips this call entirely, stranding a staged overlay under a name the
			// catalog no longer holds — `commitConnectionOverlays` then raises its orphan
			// INTERNAL at commit instead of flushing those rows. The `renameTable` route has no
			// such window: it re-keys before the swap, so a later throw leaves both at `newName`.
			await this.adoptRename(db, schemaName, oldName, newName, db.schemaManager.getTable(schemaName, newName));
		}
		await this.underlying.finalizeRename?.(db, schemaName, oldName, newName);
	}

	/**
	 * Connects a fresh underlying table under the post-rename name and records it in
	 * `underlyingTables`, restoring the "every staged overlay resolves to an underlying"
	 * invariant that {@link adoptRename}'s eviction would otherwise break.
	 *
	 * `templateSchema` is the renamed table's catalog `TableSchema` — pre-rename or
	 * post-rename depending on the route (see {@link adoptRename}); it is cloned under the new
	 * name so the underlying module sees the same column layout, PK, and vtab args it was
	 * created with.
	 *
	 * NOTE: `pAux` is passed as `undefined`: the aux data the engine hands
	 * `IsolationModule.connect()` belongs to *this* wrapper's registration, not the
	 * underlying's, and both bundled underlyings (`MemoryTableModule`, `StoreModule`)
	 * ignore the parameter — the same assumption `connect()` already relies on when it
	 * forwards its own caller's `pAux` straight through. If a third-party underlying ever
	 * reads `pAux` in `connect()`, `IsolationModule` must capture the underlying's own aux
	 * data at registration and hand it back here.
	 */
	private async reconnectUnderlyingAfterRename(
		db: Database,
		schemaName: string,
		newName: string,
		templateSchema: TableSchema | undefined,
	): Promise<void> {
		if (!templateSchema) {
			throw new QuereusError(
				`Isolation layer: cannot re-resolve underlying table for renamed '${schemaName}.${newName}' — `
				+ `the rename left no catalog entry to rebuild it from, and a staged overlay depends on it.`,
				StatusCode.INTERNAL,
			);
		}
		const renamedSchema: TableSchema = { ...templateSchema, name: newName };
		const underlyingTable = await this.underlying.connect(
			db,
			undefined,
			templateSchema.vtabModuleName,
			schemaName,
			newName,
			templateSchema.vtabArgs ?? {},
			renamedSchema,
		);
		this.setUnderlyingState(schemaName, newName, { underlyingTable });
	}

	/**
	 * Re-keys all entries of a connection-scoped map (`<dbId>:<schema>.<table>`)
	 * from oldName to newName, leaving entries for other tables untouched.
	 * Returns how many entries moved.
	 */
	private rekeyConnectionScopedMap<V>(
		map: Map<string, V>,
		schemaName: string,
		oldName: string,
		newName: string,
	): number {
		// Length of the LOWERCASED suffix: keys are stored lowercased, and case folding is
		// not always length-preserving (`'İ'.toLowerCase()` is two code units).
		const oldSuffixLength = `:${schemaName}.${oldName}`.toLowerCase().length;
		const newSuffix = `:${schemaName}.${newName}`.toLowerCase();
		const oldKeys = this.connectionScopedKeys(map, schemaName, oldName);
		for (const oldKey of oldKeys) {
			const value = map.get(oldKey)!;
			map.delete(oldKey);
			map.set(`${oldKey.substring(0, oldKey.length - oldSuffixLength)}${newSuffix}`, value);
		}
		return oldKeys.length;
	}

	/**
	 * Carries one overlay across an ALTER PRIMARY KEY, which no overlay can follow in place:
	 * its layer BTrees are keyed by the OLD primary key, and a staged tombstone identifies the
	 * row it deletes BY that key — under a new key a tombstone's identity columns may be
	 * placeholder NULLs, i.e. garbage. So:
	 *
	 * - An overlay WITH staged rows is either the ISSUER's — unreachable, {@link alterTable}
	 *   rejected it before the underlying mutated, so assert INTERNAL — or FOREIGN, which is
	 *   poisoned exactly like a foreign overlay whose staged values a retype cannot convert.
	 * - A CLEAN overlay stages nothing; it is swapped for a fresh empty staging table built
	 *   from the post-alter schema, so later writes in this transaction key by the new primary
	 *   key. The fresh table's connection registers lazily at its first write, replaying the
	 *   active savepoint stack — correct for a table with no pre-existing staged rows (the
	 *   replay hazard is only ever about rows copied beneath it, and there are none).
	 */
	private async replaceOverlayForPrimaryKeyChange(
		key: string,
		state: ConnectionOverlayState,
		isIssuer: boolean,
		schemaName: string,
		tableName: string,
		updatedSchema: TableSchema,
		change: SchemaChangeInfo,
	): Promise<void> {
		if (state.hasChanges) {
			if (isIssuer) {
				throw new QuereusError(
					`Isolation layer: the issuer's overlay for '${schemaName}.${tableName}' reached alterPrimaryKey migration with staged rows; the pre-mutation guard in alterTable must reject this first.`,
					StatusCode.INTERNAL,
				);
			}
			state.poison = { message: buildAlterPoisonMessage(schemaName, tableName, change) };
			return;
		}
		// NOTE: this is the only remaining path that swaps an overlay table rather than adopting
		// the change in place, so a registered `IsolatedConnection` keeps the OLD overlay's
		// connection (captured at construction, isolated-connection.ts) and forwards its
		// savepoint/rollback calls to a released table. Benign today: the swapped overlay is
		// clean, so nothing staged is lost, and the fresh overlay registers its own connection
		// with the `Database` on its first write and receives the broadcasts directly. If this
		// swap ever becomes reachable with staged rows, or per-connection state moves onto
		// `IsolatedConnection`, retarget the connection here.
		const fresh = await this.overlayModule.create(state.db, this.createOverlaySchema(updatedSchema));
		this.connectionOverlays.set(key, { overlayTable: fresh, hasChanges: false, db: state.db });
		await this.releaseOverlayTable(state);
	}

	/**
	 * Creates overlay schema from underlying schema.
	 * Adds the two private columns and uses unique name to avoid conflicts. They come last, the
	 * tombstone first; see `changed-columns.ts` for what the second one holds.
	 *
	 * Called by IsolatedTable when lazily creating its overlay, and by the ALTER PRIMARY KEY
	 * clean-overlay swap (`replaceOverlayForPrimaryKeyChange`). Index DDL and every other ALTER
	 * adopt in place — a new UNIQUE arrives through {@link createOverlayIndexSchema} /
	 * {@link overlayPredicate}, which this method shares.
	 *
	 * Every copied secondary index — and every copied UNIQUE constraint, including the ones
	 * a UNIQUE index derives — is narrowed to a PARTIAL structure over live rows only
	 * (`<tombstone> = 0`), AND-ed onto whatever partial predicate it already carried. A
	 * tombstone is a deletion marker, not a row, so no uniqueness rule may be evaluated over
	 * it: it carries its row's PK and NULL everywhere else, so a UNIQUE structure whose
	 * columns all sit inside the PK would otherwise see two deleted rows as duplicates.
	 * (Non-PK unique columns escaped only because their tombstone key is NULL and SQL treats
	 * NULLs as distinct.) The overlay's PRIMARY KEY uniqueness is NOT narrowed — it must keep
	 * covering tombstones so a re-insert at a tombstoned PK is detected and converted.
	 *
	 * `IsolatedTable.mergedSecondaryIndexQuery` seeks these indexes for the live staged rows
	 * a read's window admits, so narrowing them is what it expects. A copied partial index
	 * then holds only the live rows its base predicate admits, as the underlying's does.
	 *
	 * NOTE: a base column already named {@link tombstoneColumn} lands here as a SECOND column
	 * of that name (likewise {@link changedColumnsColumn}), and `columnIndexMap` resolves the
	 * name to the appended flag. Harmless today — every consumer reaches the flag by index, and
	 * reads, merged scans, a unique secondary index over that column and a staged deletion all behave exactly as they do
	 * for a non-colliding name. If anything ever resolves the overlay's columns BY NAME (a
	 * hand-built overlay predicate, a module that re-derives its own index map from the
	 * column list), give the overlay a collision-free flag name here instead. ALTER into the
	 * name is rejected outright — see {@link assertColumnNameNotPrivate} for why that one
	 * cannot be tolerated.
	 */
	createOverlaySchema(baseSchema: TableSchema): TableSchema {
		const tombstoneColumn = {
			name: this.tombstoneColumn,
			logicalType: {
				name: 'INTEGER',
				physicalType: PhysicalType.INTEGER,
			},
			notNull: true,
			primaryKey: false,
			pkOrder: 0,
			defaultValue: null,
			collation: 'BINARY',
			generated: false,
		};

		const changedColumnsColumn = {
			...tombstoneColumn,
			name: this.changedColumnsColumn,
			logicalType: {
				name: 'TEXT',
				physicalType: PhysicalType.TEXT,
			},
			notNull: false,
		};

		const tombstoneIndex = baseSchema.columns.length;
		const newColumns = [...baseSchema.columns, tombstoneColumn, changedColumnsColumn];
		const newColumnIndexMap = new Map(baseSchema.columnIndexMap);
		newColumnIndexMap.set(this.tombstoneColumn.toLowerCase(), tombstoneIndex);
		newColumnIndexMap.set(this.changedColumnsColumn.toLowerCase(), changedColumnsIndex(tombstoneIndex));

		// Use unique ID to avoid conflicts when multiple overlays exist
		const overlayId = generateOverlayId();
		const overlayName = `_overlay_${baseSchema.name}_${overlayId}`;

		return {
			...baseSchema,
			name: overlayName,
			columns: newColumns,
			columnIndexMap: newColumnIndexMap,
			indexes: baseSchema.indexes?.map(idx => this.createOverlayIndexSchema(idx, baseSchema.name, overlayName)),
			uniqueConstraints: baseSchema.uniqueConstraints?.map(uc => ({
				...uc,
				predicate: this.overlayPredicate(uc.predicate, baseSchema.name, overlayName),
			})),
		};
	}

	/**
	 * The overlay-flavored form of one base `IndexSchema`: same name and columns, predicate
	 * narrowed to live rows and rescoped onto the overlay's table name (see
	 * {@link overlayPredicate}).
	 *
	 * Shared by {@link createOverlaySchema}, which maps the whole index set when an overlay is
	 * first created, and {@link createIndex}, which hands a single index to an overlay that is
	 * already open — so both produce structurally identical entries, and the UNIQUE constraint
	 * `MemoryTableManager.createIndex` synthesizes from a unique index inherits the same
	 * predicate either way.
	 */
	private createOverlayIndexSchema(idx: IndexSchema, baseName: string, overlayName: string): IndexSchema {
		return { ...idx, predicate: this.overlayPredicate(idx.predicate, baseName, overlayName) };
	}

	/**
	 * `<base predicate, rescoped to the overlay> AND <tombstone> = 0`.
	 *
	 * A partial-index / UNIQUE predicate copied from the base carries a self-qualifier bound to
	 * the base table's name (e.g. `where t.v > 0`). The overlay renames the table to
	 * `overlayName`, so that qualifier now names a DIFFERENT table than the overlay's
	 * MemoryIndex is scoped to — and `compilePredicate` rejects a foreign qualifier at
	 * index-build time (see partial-index-predicate table-qualifier rejection). Rescope the
	 * self-qualifier to the overlay name so it stays a self-reference. A foreign qualifier
	 * cannot occur here: `compilePredicate` already rejected one when the base index/UNIQUE
	 * was created, so every qualifier present is the base name.
	 *
	 * Part of {@link AlterMigrationHost} — `alter-migration.ts` builds an overlay UNIQUE index
	 * through this same seam.
	 */
	overlayPredicate(base: Predicate | undefined, baseName: string, overlayName: string): Predicate {
		const rescoped = base ? rescopePredicateQualifier(base, baseName, overlayName) : undefined;
		return andPredicate(rescoped, this.liveRowPredicate());
	}

	/**
	 * `<tombstoneColumn> = 0` — the partial-structure predicate that scopes an overlay index
	 * or UNIQUE constraint to live rows. Built as an AST rather than parsed from text because
	 * the tombstone column name is host-configurable.
	 *
	 * NOTE: the default overlay is a `MemoryTableModule`, which honors `IndexSchema.predicate`
	 * and `UniqueConstraintSchema.predicate`. A host that injects its own `config.overlay`
	 * module must honor them too, or its overlay will re-enforce uniqueness over tombstones.
	 */
	private liveRowPredicate(): Predicate {
		return {
			type: 'binary',
			operator: '=',
			left: { type: 'column', name: this.tombstoneColumn },
			right: { type: 'literal', value: 0 },
		};
	}
}

function andPredicate(base: Predicate | undefined, extra: Predicate): Predicate {
	return base ? { type: 'binary', operator: 'AND', left: base, right: extra } : extra;
}

/**
 * Deep-clone `pred`, rewriting every column reference whose `table` qualifier names
 * `fromName` (case-insensitive) to `toName`. Depth-blind structural walk — a `column`
 * node is identified by `type === 'column'`; every other node is cloned verbatim. Used
 * to re-anchor a base table's partial-predicate self-qualifier onto the renamed overlay
 * table (see {@link IsolationModule.createOverlaySchema}).
 */
function rescopePredicateQualifier(pred: Predicate, fromName: string, toName: string): Predicate {
	const fromLower = fromName.toLowerCase();
	const clone = (v: unknown): unknown => {
		if (v === null || typeof v !== 'object') return v;
		if (Array.isArray(v)) return v.map(clone);
		const out: Record<string, unknown> = {};
		for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
			out[k] = clone(val);
		}
		if (out.type === 'column' && typeof out.table === 'string' && out.table.toLowerCase() === fromLower) {
			out.table = toName;
		}
		return out;
	};
	return clone(pred) as Predicate;
}
