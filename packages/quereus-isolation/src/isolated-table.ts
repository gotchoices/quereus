import type { CollationResolver, Database, DatabaseInternal, MaybePromise, Row, SqlValue, TableIndexSchema as IndexSchema, FilterInfo, SchemaChangeInfo, TableSchema, TableStatistics, UniqueConstraintSchema, CompiledPredicate, UpdateArgs, VirtualTableConnection, UpdateResult, AccessPath, IndexDescriptor, IndexKeyColumn } from '@quereus/quereus';
import { VirtualTable, compareSqlValues, compareSqlValuesFast, BINARY_COLLATION, isUpdateOk, ConflictResolution, compilePredicate, QuereusError, StatusCode, resolveUniqueEnforcementCollations, uniqueEnforcementCollations, uniqueEnforcementComparators, uniqueColumnsChanged, retargetFilterInfoIndex, PRIMARY_INDEX_NAME, coerceRowToSchema, IndexConstraintOp, decodeIdxStr, createTypedComparator, hasSemanticOrdering } from '@quereus/quereus';
import type { IssuerRowSources } from '@quereus/quereus';
import type { IsolationModule } from './isolation-module.js';
import type { ConnectionOverlayState } from './isolation-types.js';
import { IsolatedConnection, type IsolatedTableCallback } from './isolated-connection.js';
import { mergeStreams, createMergeEntry, createTombstone } from './merge-iterator.js';
import type { MergeEntry, MergeConfig, SortKeyComparator } from './merge-types.js';
import { indexKeyOf, makeFullScanFilterInfo, makeSecondaryIndexEqSeekFilter } from './filter-info.js';
import { type PkEquals, type PkKeyShape, EMPTY_PK_KEY_SHAPE, makePkKeyShape, pkEqualsFromShape, probeRowByPk } from './pk-probe.js';
import { changedColumnsIndex, makePkKeySerializer } from './overlay-rows.js';
import { createColumnIds, encodeChangedColumns, unionChangedColumns } from './changed-columns.js';
import { type OverlayKeyIndex, type PkKeyOf, invalidateOverlayKeyIndex, recordOverlayKey, resolveOverlayKeyIndex } from './overlay-key-index.js';
import { keyHonorsCollation, planOverlayIndexSeeks } from './overlay-seek.js';

/** The cache entry served while `tableSchema` is still unpopulated; never mutated. */
const EMPTY_PK_SHAPE_ENTRY: { shape: PkKeyShape; equals: PkEquals } = {
	shape: EMPTY_PK_KEY_SHAPE,
	equals: pkEqualsFromShape(EMPTY_PK_KEY_SHAPE),
};

/**
 * The window matcher {@link IsolatedTable.buildConstraintMatcher} returns when the scan
 * pushes no window at all. Shared (rather than a fresh closure per call) so a caller can
 * identity-test it and skip the per-row call on the full-scan path.
 */
const MATCH_ALL_ROWS = (_row: Row): boolean => true;

/** The order a reversed walk emits a key in, given the order a forward walk emits it in. */
const reverseComparator = (compare: SortKeyComparator): SortKeyComparator =>
	(a, b) => -compare(a, b);

/**
 * Information about which index is being scanned, and in which direction.
 * `unordered`: a stream whose row order nothing above relies on (an `unorderedIndex` access path).
 */
type IndexScanInfo =
	| { type: 'primary'; reverse: boolean }
	| { type: 'secondary'; indexName: string; columnIndices: number[]; keyColumns: readonly IndexKeyColumn[]; reverse: boolean }
	| { type: 'unordered' };

/**
 * The transaction's staged changes as a merged read over a non-primary-key stream needs
 * them: which underlying rows they replace, and which of their live rows the query admits.
 */
interface OverlayDelta {
	/** Whether the overlay stages a change (insert, update or delete) to this row's primary key. */
	shadows(row: Row): boolean;
	/** The overlay's live (non-tombstone) rows inside the query's window, tombstone column removed. */
	rows: Row[];
}

/**
 * A table wrapper that provides transaction isolation via an overlay.
 *
 * Each IsolatedTable instance accesses a connection-scoped overlay that is:
 * - Created lazily on first write
 * - Shared across all IsolatedTable instances in the same transaction
 * - Stored in the IsolationModule's connection overlay map
 *
 * This provides true per-connection isolation - each connection's uncommitted
 * changes are invisible to other connections, but visible to all queries
 * within the same connection.
 *
 * Reads merge overlay changes with underlying data.
 * Writes go to overlay only until commit.
 */
export class IsolatedTable extends VirtualTable implements IsolatedTableCallback {
	readonly isolationModule: IsolationModule;
	private readonly underlyingTable: VirtualTable;
	private readonly readCommitted: boolean;

	private registeredConnection: IsolatedConnection | null = null;

	/**
	 * Lazy cache of compiled partial-UNIQUE predicates. Keyed on the
	 * UniqueConstraintSchema object identity — a new constraint object
	 * after CREATE/DROP INDEX produces a fresh compile, and the WeakMap
	 * lets the GC reclaim entries for retired constraints.
	 */
	private readonly predicateCache: WeakMap<UniqueConstraintSchema, CompiledPredicate> = new WeakMap();

	/**
	 * `db.getCollationResolver()`, bound once at connect. Both the overlay/underlying
	 * merge comparators and the UNIQUE conflict checks resolve collation names through
	 * it, so a collation registered with `db.registerCollation` participates instead of
	 * silently degrading to BINARY.
	 *
	 * The overlay's key comparator and the underlying table's must agree on which keys are
	 * equal, or a staged row fails to shadow the base row it replaces; both now derive from
	 * this one database registry. They need not agree on order: the merge sorts staged rows
	 * under the underlying's order on every read.
	 */
	private readonly collationResolver: CollationResolver;

	/**
	 * The PK key shape (per-column comparison functions and sort directions) and the
	 * equality test derived from it, memoized against the `TableSchema` object identity —
	 * an `alter table` hands this instance a fresh (frozen) schema object, which
	 * invalidates the entry. Both are built by `pk-probe.ts`, which is also what the
	 * commit flush uses, so the merge order, the write path's "same logical key" test,
	 * and the flush's existence probes cannot drift apart.
	 */
	private pkShapeCache?: { schema: TableSchema; shape: PkKeyShape; equals: PkEquals };

	/**
	 * The `VirtualTable` statistics pair, forwarded to the wrapped table.
	 *
	 * Declared as optional FIELDS and wired in the constructor only when the underlying
	 * implements the corresponding hook, so "this module reports no statistics" / "this
	 * module cannot store statistics" survives the wrapping. A plain delegating method
	 * would always be present, and `ANALYZE` reads a present `getStatistics` as a real
	 * report (see `collectTableStatistics` in runtime/emit/analyze.ts) and a present
	 * `saveStatistics` as durable storage — so an unconditional wrapper would answer for a
	 * module that declined to.
	 *
	 * Neither is overlay-aware, and the underlying answers for the COMMITTED base alone. That
	 * is the right answer while this connection's overlay is clean, and the wrong one the
	 * moment it is dirty: every other read through this table merges the overlay, so an
	 * `ANALYZE` inside the transaction that reported the committed size would be the one read
	 * that does not see this connection's own writes. So `getStatistics` DECLINES (returns
	 * `undefined`, which the contract reads as "collect it yourself") whenever the overlay has
	 * changes, and `ANALYZE` falls back to the merged scan — which folds the delta in for free,
	 * since it is the same scan it would have run had the underlying reported nothing.
	 *
	 * The decline is scoped to the dirty window on purpose: outside a transaction — the case
	 * `ANALYZE` is actually run in — the cheap exact report still wins and nothing scans.
	 *
	 * Without the `saveStatistics` half in particular, an isolated store table could never
	 * persist what `ANALYZE` collected for it, and nothing would say so: the hook is
	 * optional, so a dropped delegation is indistinguishable from a module that cannot store.
	 */
	readonly getStatistics?: () => Promise<TableStatistics | undefined> | TableStatistics | undefined;
	readonly saveStatistics?: (stats: TableStatistics) => Promise<void>;

	/**
	 * Returns the connection-scoped set of savepoint depths that pre-date the overlay.
	 * Stored in IsolationModule (keyed by db+schema+table) so all IsolatedTable instances
	 * for the same connection see the same set — important because each statement creates
	 * a fresh IsolatedTable instance via module.connect(), so instance-local state would
	 * be lost between the createSavepoint callback and the ensureOverlay() call.
	 *
	 * NOTE: keyed by the name this IsolatedTable was *constructed* with, which after a
	 * mid-transaction `alter table … rename to …` is the pre-rename name. Deliberate:
	 * this same instance stays the registered connection's callback object for the rest
	 * of the transaction and clears the set at commit/rollback, so the key must not move
	 * out from under it. A statement after the rename connects a fresh IsolatedTable under
	 * the new name, which builds its own set from `Database.registerConnection`'s savepoint
	 * replay. See `IsolationModule.adoptRename`.
	 */
	private get savepointsBeforeOverlay(): Set<number> {
		return this.isolationModule.getPreOverlaySavepoints(this.db, this.schemaName, this.tableName);
	}

	/**
	 * @param schemaName Schema name as supplied to `IsolationModule.create()`/`.connect()` — the
	 *   same identity `IsolationModule.underlyingTables` is keyed by.
	 * @param tableName Bare table name from the same source. These MUST NOT be read off
	 *   `underlyingTable.schemaName` / `.tableName`: `VirtualTable.tableName` is contracted bare,
	 *   but an underlying module that reports a schema-qualified name there (lamina-quereus does,
	 *   using the field as a catalogue key) would key this table's overlay as
	 *   `<dbId>:store.store.widget` while `underlyingTables` holds `store.widget`. The commit
	 *   flush looks the overlay's key up in `underlyingTables`, misses, and silently discards
	 *   every staged row. Keying off the connect-time pair keeps both maps on one identity by
	 *   construction, whatever the underlying self-reports.
	 */
	constructor(
		db: Database,
		module: IsolationModule,
		schemaName: string,
		tableName: string,
		underlyingTable: VirtualTable,
		readCommitted: boolean = false
	) {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		super(db, module as any, schemaName, tableName);
		this.isolationModule = module;
		this.underlyingTable = underlyingTable;
		this.readCommitted = readCommitted;
		this.collationResolver = db.getCollationResolver();
		// Schema comes from underlying - may be populated lazily by the underlying module
		this.tableSchema = underlyingTable.tableSchema;
		// The executor reads these opt-ins off the table it writes to — this wrapper — so
		// mirror the underlying module's. Both descriptions then reach the overlay write
		// (`update` spreads `args`) but not the underlying `update()` at flush, which builds
		// fresh args; see tickets/backlog/feat-isolation-forwards-write-scope-at-flush.md.
		this.wantStatements = underlyingTable.wantStatements;
		this.wantWriteScope = underlyingTable.wantWriteScope;
		// Statistics delegation — present iff the underlying implements it (see the fields).
		const reportStats = underlyingTable.getStatistics;
		if (reportStats) this.getStatistics = () => this.hasChanges ? undefined : reportStats.call(underlyingTable);
		const persistStats = underlyingTable.saveStatistics;
		if (persistStats) this.saveStatistics = stats => persistStats.call(underlyingTable, stats);
		// Index DDL delegation — present iff the module hook is (see the fields).
		const moduleCreateIndex = module.createIndex;
		if (moduleCreateIndex) {
			this.createIndex = async (indexInfo, rows) => {
				await moduleCreateIndex.call(module, this.db, this.schemaName, this.tableName, indexInfo, rows);
				this.tableSchema = this.underlyingTable.tableSchema;
			};
		}
		const moduleDropIndex = module.dropIndex;
		if (moduleDropIndex) {
			this.dropIndex = async (indexName) => {
				await moduleDropIndex.call(module, this.db, this.schemaName, this.tableName, indexName);
				this.tableSchema = this.underlyingTable.tableSchema;
			};
		}
	}

	/**
	 * Gets the tombstone column name from the module.
	 */
	private get tombstoneColumn(): string {
		return this.isolationModule.tombstoneColumn;
	}

	/**
	 * Gets the connection-scoped overlay state, or undefined if no overlay exists yet.
	 */
	private getOverlayState(): ConnectionOverlayState | undefined {
		return this.isolationModule.getConnectionOverlay(this.db, this.schemaName, this.tableName);
	}

	/**
	 * Throws if this connection's overlay was poisoned by a cross-connection DDL: an ALTER
	 * that could not migrate it (see `IsolationModule.alterTable`), leaving its rows in the
	 * PRE-alter column layout, or a DROP TABLE that removed the table underneath it (see
	 * `IsolationModule.destroy`). Either way it can neither be merged into a read nor
	 * flushed. Called at the data-op chokepoints (write, the merged read branch, and the
	 * commit flush) — never on the committed-snapshot read path, which bypasses the overlay
	 * entirely and stays safe. The connection recovers by rolling back, which discards the
	 * overlay (and its poison).
	 */
	private assertOverlayUsable(): void {
		const state = this.getOverlayState();
		if (state?.poison) {
			throw new QuereusError(state.poison.message, StatusCode.CONSTRAINT);
		}
	}

	/**
	 * Gets the overlay table, or undefined if no overlay exists yet.
	 */
	private get overlayTable(): VirtualTable | undefined {
		return this.getOverlayState()?.overlayTable;
	}

	/**
	 * Gets whether this connection has uncommitted changes.
	 */
	private get hasChanges(): boolean {
		return this.getOverlayState()?.hasChanges ?? false;
	}

	/**
	 * Sets the hasChanges flag in the connection-scoped overlay state.
	 */
	private setHasChanges(value: boolean): void {
		const state = this.getOverlayState();
		if (state) {
			state.hasChanges = value;
		}
	}

	/**
	 * Lazily creates the overlay table on first write.
	 *
	 * The overlay is stored in connection-scoped storage, so it persists
	 * across multiple IsolatedTable instances within the same transaction.
	 *
	 * The schema is obtained from the underlying table at this point,
	 * supporting scenarios where schema is discovered lazily from storage.
	 */
	private async ensureOverlay(): Promise<VirtualTable> {
		// Check if overlay already exists for this connection
		const existingState = this.getOverlayState();
		if (existingState) {
			return existingState.overlayTable;
		}

		// Get schema from underlying table (may have been populated lazily)
		const schema = this.underlyingTable.tableSchema;
		if (!schema || schema.columns.length === 0) {
			throw new Error(
				`Cannot create isolation overlay: underlying table '${this.tableName}' has no schema. ` +
				'Ensure the underlying module provides schema before performing writes.'
			);
		}

		// Update our schema reference in case it was populated lazily
		this.tableSchema = schema;

		// Create overlay schema with tombstone column
		const overlaySchema = this.isolationModule.createOverlaySchema(schema);

		// Create the overlay table.
		// overlaySchema already contains indexes (copied from the base schema by
		// createOverlaySchema), so the overlay's BaseLayer initialises all secondary
		// indexes from the schema during construction.  No explicit createIndex loop
		// is needed, and calling it would throw a "duplicate index" error.
		const overlayTable = await this.isolationModule.overlayModule.create(this.db, overlaySchema);

		// If savepoints were taken before the overlay existed, pre-register the
		// overlay's connection now so MemoryTable.ensureConnection() reuses it
		// instead of creating a fresh one on the first overlay.update() (which
		// would skip the savepoint-stack replay done by Database.registerConnection
		// at this exact call). The replay itself is performed by
		// Database.registerConnection — see registerConnection in database.ts.
		if (this.savepointsBeforeOverlay.size > 0 && overlayTable.createConnection) {
			const preAlignedConn = await overlayTable.createConnection();
			await (this.db as DatabaseInternal).registerConnection(preAlignedConn);
		}

		// Store in connection-scoped storage. `db` rides along so the module can free this
		// overlay's staging table on any discard path (see IsolationModule.releaseOverlayTable).
		const state: ConnectionOverlayState = {
			overlayTable,
			hasChanges: false,
			db: this.db,
		};
		this.isolationModule.setConnectionOverlay(this.db, this.schemaName, this.tableName, state);

		return overlayTable;
	}

	/**
	 * Ensures a connection is registered with the database for transaction coordination.
	 * This is called before any read or write operation.
	 *
	 * Multiple IsolatedTable instances may be created per transaction (one per getVTable()
	 * call in the runtime). Without reuse, each instance would register a fresh
	 * IsolatedConnection, causing DeferredConstraintQueue.findConnection() to find multiple
	 * covering candidates and throw. We therefore reuse the first covering connection
	 * already registered for this table.
	 *
	 * Concurrent first-reads coalesce through the module-level in-flight memo
	 * (`IsolationModule.coalesceConnectionBuild`, keyed per db+table) rather than a
	 * per-instance one: the runtime connects a FRESH `IsolatedTable` per scan, so
	 * two concurrent scans of one table land on distinct instances and only a memo
	 * that spans all wrappers for the (db, table) can collapse them onto one
	 * registered covering connection. The resolved connection is cached in
	 * `registeredConnection` so subsequent reads on THIS instance fast-path — this
	 * is the only place that field is set when the build was coalesced onto another
	 * instance's in-flight promise (that instance's `buildConnection` ran, ours did
	 * not).
	 */
	private async ensureConnection(): Promise<IsolatedConnection> {
		if (this.registeredConnection) return this.registeredConnection;
		const conn = await this.isolationModule.coalesceConnectionBuild(
			this.db,
			this.schemaName,
			this.tableName,
			() => this.buildConnection(),
		) as IsolatedConnection;
		this.registeredConnection = conn;
		return conn;
	}

	/**
	 * Builds (or reuses) the registered connection for this table. Always called
	 * through `IsolationModule.coalesceConnectionBuild` so concurrent callers —
	 * across all `IsolatedTable` instances for this (db, table) — share one build.
	 *
	 * The covering-reuse check stays INSIDE this coalesced body so a connection
	 * registered by another instance between calls (e.g. after the memo cleared on
	 * settle) is still picked up by the next read.
	 * `registeredConnection` is assigned only on the success paths (covering reuse
	 * or a completed `registerConnection`); a thrown `registerConnection` /
	 * overlay `createConnection` leaves it null and rejects the in-flight promise,
	 * which `coalesceConnectionBuild` clears so a later read rebuilds.
	 */
	private async buildConnection(): Promise<IsolatedConnection> {
		// Reuse an existing covering (IsolatedConnection) if one is already registered
		// for this table — avoids accumulating one IsolatedConnection per statement.
		//
		// NOTE: a rename leaves the covering connection registered under the OLD name
		// (StoreModule.renameTable evicts only its own StoreConnections), so a table later
		// created under that freed name adopts that stale connection here. Sound today only
		// because the overlay and underlying maps are keyed by table name rather than by
		// connection, so each table still resolves its own state. If per-connection state
		// ever moves onto IsolatedConnection, retarget the connection across the rename.
		//
		// Those maps belong to one module instance. When the module has been replaced, a
		// connection of the instance before can still be here under such an old name, and it
		// flushes that instance's overlays, never ours: adopting it would lose every write.
		const qualifiedName = `${this.schemaName}.${this.tableName}`;
		const existing = (this.db as DatabaseInternal).getConnectionsForTable(qualifiedName);
		const existingCovering = existing.find((c: VirtualTableConnection): c is IsolatedConnection =>
			c instanceof IsolatedConnection && c.coordinates(this.isolationModule));
		if (existingCovering) {
			this.registeredConnection = existingCovering;
			return existingCovering;
		}

		// Create connection - overlay connection created lazily if needed
		const overlayConn = this.overlayTable
			? await Promise.resolve(this.overlayTable.createConnection?.())
			: undefined;

		const connection = new IsolatedConnection(
			`${this.schemaName}.${this.tableName}`,
			undefined,
			overlayConn,
			this
		);

		// Register connection with the database for transaction management
		await (this.db as DatabaseInternal).registerConnection(connection);
		this.registeredConnection = connection;
		return connection;
	}

	// ==================== Connection Management ====================

	/**
	 * Creates a new isolated connection for transaction support.
	 * The connection includes this table as a callback so commit/rollback
	 * operations properly flush/clear the overlay.
	 *
	 * Refused on a committed-snapshot instance: an `IsolatedConnection` gets registered with
	 * the Database and then receives begin/commit/rollback broadcasts, and
	 * `docs/module-authoring.md` § "Committed-Snapshot Reads (`_readCommitted`)" forbids a
	 * `_readCommitted` connection joining the writer's transaction. Nothing in-tree reaches
	 * this on a committed instance today (the committed `query` path returns before
	 * `ensureConnection`), so the throw is a guard against a future caller, not a live path.
	 */
	createConnection(): MaybePromise<VirtualTableConnection> {
		if (this.readCommitted) {
			throw new QuereusError(
				`Cannot create a transaction connection on a committed-snapshot read of '${this.schemaName}.${this.tableName}': ` +
				'a _readCommitted connection must not join the writer\'s transaction',
				StatusCode.MISUSE
			);
		}
		const underlyingConn = this.underlyingTable.createConnection?.();
		// Overlay connection created lazily - may not exist yet
		const overlayConn = this.overlayTable?.createConnection?.();

		// Handle sync/async connection creation
		if (underlyingConn instanceof Promise || overlayConn instanceof Promise) {
			return this.createConnectionAsync(underlyingConn, overlayConn);
		}

		return new IsolatedConnection(
			`${this.schemaName}.${this.tableName}`,
			underlyingConn,
			overlayConn,
			this  // Include callback for commit/rollback handling
		);
	}

	private async createConnectionAsync(
		underlyingConn: MaybePromise<VirtualTableConnection> | undefined,
		overlayConn: MaybePromise<VirtualTableConnection> | undefined
	): Promise<VirtualTableConnection> {
		const [underlying, overlay] = await Promise.all([
			underlyingConn,
			overlayConn,
		]);
		return new IsolatedConnection(`${this.schemaName}.${this.tableName}`, underlying, overlay, this);
	}

	// ==================== Query Operations ====================

	/**
	 * Query the table, merging overlay with underlying.
	 *
	 * When overlay is empty or doesn't exist, delegates directly to underlying for efficiency.
	 * When overlay has changes, merges both streams using the appropriate key order.
	 *
	 * For primary key scans: merge by PK order
	 * For secondary index scans: merge by (indexKey, PK) order
	 */
	query(filterInfo: FilterInfo): AsyncIterable<Row> {
		if (!this.underlyingTable.query) {
			throw new Error('Underlying table does not support query');
		}

		// Fast path: no overlay or no changes, or a committed-snapshot read — skip overlay.
		// A poisoned overlay always has hasChanges === true, so this path never serves it;
		// a committed.<table> (readCommitted) read reaches here and stays safe — it reads
		// only the underlying and never merges the poisoned overlay.
		if (this.readCommitted || !this.overlayTable || !this.hasChanges) {
			return this.underlyingTable.query(filterInfo);
		}

		// Merged branch: a poisoned overlay cannot be merged (pre-alter row layout, or the
		// table itself is gone) — error before touching it.
		this.assertOverlayUsable();

		// Merge overlay with underlying (with connection ensured)
		return this.mergedQueryWithConnection(filterInfo);
	}

	/**
	 * Wrapper that ensures connection before merging, and owns the run-time row window.
	 *
	 * `FilterInfo.limit` / `offset` count rows of the stream the plan sees, which here is the
	 * merged one. Neither side may apply them: the underlying would stop or seek among
	 * committed rows the overlay then shadows (a row this transaction deleted or re-keyed
	 * fills the limit, and the rows that should replace it are never read), and staged
	 * inserts and deletes shift every ordinal position. So both sides get the window
	 * stripped and it is applied here, to the merged output.
	 */
	private async *mergedQueryWithConnection(filterInfo: FilterInfo): AsyncGenerator<Row> {
		await this.ensureConnection();
		const { limit, offset, ...unwindowed } = filterInfo;
		yield* applyRowWindow(this.mergedQuery(unwindowed), offset ?? 0, limit);
	}

	/**
	 * Performs merged query combining overlay and underlying data.
	 *
	 * For primary key scans: uses position-based merge. The underlying scan alone sets the
	 * order, and the overlay's entries are sorted to match it, so they align with underlying
	 * rows by PK.
	 *
	 * For secondary index scans: uses PK-exclusion approach because overlay entries
	 * may have different index key values than the underlying rows they shadow
	 * (tombstones have null non-PK columns; updates may change the indexed column).
	 *
	 * For a stream with no describable order: the same PK exclusion, as a set merge.
	 */
	private async *mergedQuery(filterInfo: FilterInfo): AsyncGenerator<Row> {
		const state = this.getOverlayState();
		if (!state) {
			yield* this.underlyingTable.query!(filterInfo);
			return;
		}
		const overlay = state.overlayTable;

		const indexInfo = this.resolveScanIndex(filterInfo);

		if (indexInfo.type === 'secondary') {
			yield* this.mergedSecondaryIndexQuery(state, filterInfo, indexInfo);
			return;
		}
		if (indexInfo.type === 'unordered') {
			yield* this.mergedUnorderedQuery(state, filterInfo);
			return;
		}

		// Primary key scan - use standard sort-key merge
		const mergeConfig = this.buildMergeConfig(indexInfo);
		const overlayFilterInfo = this.adaptFilterInfoForOverlay(filterInfo);
		const overlayStream = this.queryOverlayAsMergeEntries(
			overlay, overlayFilterInfo, mergeConfig.compareSortKey ?? mergeConfig.comparePK);
		const underlyingStream = this.underlyingTable.query!(this.underlyingFilterInfoForMerge(filterInfo, []));
		yield* mergeStreams(overlayStream, underlyingStream, mergeConfig);
	}

	/**
	 * Merged query strategy for secondary index scans.
	 *
	 * Instead of position-based merging (which fails when overlay entries have
	 * different index key values than the underlying rows they shadow), this:
	 * 1. Takes the modified PKs from the overlay's key index, and the non-tombstone data
	 *    rows inside the query's constraint window from a seek of the overlay's same-named
	 *    index or, failing one, a full overlay scan ({@link collectOverlayDelta})
	 * 2. Sorts the collected overlay rows by the scan's (indexKey, PK) sort key
	 * 3. Queries underlying via secondary index, excluding modified PKs, and merges the
	 *    sorted overlay rows in by sort key
	 *
	 * The overlay is never handed the underlying's FilterInfo. The underlying module may
	 * drive this scan under an index it minted itself (lamina mints `_column_<id>_`,
	 * `_compound_<name>_`, `_nd_<name>_`, `_intersect_<ids>_` per plan) — a name no table
	 * schema, and therefore no overlay, declares — so re-issuing it against the overlay
	 * would throw "Secondary index not found". The overlay is seeked only through an index
	 * its own schema declares, and the isolation layer filters and sorts the overlay delta
	 * itself either way.
	 */
	private async *mergedSecondaryIndexQuery(
		state: ConnectionOverlayState,
		filterInfo: FilterInfo,
		indexInfo: IndexScanInfo & { type: 'secondary' }
	): AsyncGenerator<Row> {
		if (!state.overlayTable.query) {
			yield* this.underlyingTable.query!(filterInfo);
			return;
		}

		// Step 1: the modified PKs and the in-window staged rows.
		const delta = await this.collectOverlayDelta(state, filterInfo);
		const overlayRows = delta.rows;

		// Step 2: sort the collected overlay rows by the merge's sort key. The full scan
		// emits in PK order, several seeks in seek order, and the step-3 merge walks
		// overlayRows expecting (indexKey, PK) order in the scan's direction — sorting here
		// decouples merge correctness from whatever order the overlay happens to emit.
		const mergeConfig = this.buildMergeConfig(indexInfo);
		const compareSortKey = mergeConfig.compareSortKey ?? mergeConfig.comparePK;
		const extractSortKey = mergeConfig.extractSortKey ?? mergeConfig.extractPK;
		overlayRows.sort((a, b) => compareSortKey(extractSortKey(a), extractSortKey(b)));

		// Step 3: query underlying via secondary index, filter out modified PKs

		// Merge two sorted, disjoint streams
		let oi = 0;
		const underlyingFilterInfo = this.underlyingFilterInfoForMerge(filterInfo, indexInfo.columnIndices);
		for await (const underlyingRow of this.underlyingTable.query!(underlyingFilterInfo)) {
			if (delta.shadows(underlyingRow)) {
				continue; // Skip rows modified in overlay
			}

			// Yield any overlay rows that sort before this underlying row
			while (oi < overlayRows.length) {
				const oKey = extractSortKey(overlayRows[oi]);
				const uKey = extractSortKey(underlyingRow);
				if (compareSortKey(oKey, uKey) <= 0) {
					yield overlayRows[oi++];
				} else {
					break;
				}
			}

			yield underlyingRow;
		}

		// Yield remaining overlay rows
		while (oi < overlayRows.length) {
			yield overlayRows[oi++];
		}
	}

	/**
	 * Merged query strategy for a stream whose row order cannot be described (an
	 * `unorderedIndex` access path — a multi-dimensional index answering a box, say). The
	 * plan claimed no order, so nothing above relies on one and the merge only has to
	 * produce the right SET of rows: the underlying's rows the overlay does not shadow, then
	 * the overlay's in-window rows. The primary-key merge (`mergeStreams`) is never used
	 * here, since its shadowing depends on the underlying emitting primary-key order.
	 */
	private async *mergedUnorderedQuery(state: ConnectionOverlayState, filterInfo: FilterInfo): AsyncGenerator<Row> {
		if (!state.overlayTable.query) {
			yield* this.underlyingTable.query!(filterInfo);
			return;
		}

		const delta = await this.collectOverlayDelta(state, filterInfo);
		for await (const underlyingRow of this.underlyingTable.query!(this.underlyingFilterInfoForMerge(filterInfo, []))) {
			if (!delta.shadows(underlyingRow)) yield underlyingRow;
		}
		yield* delta.rows;
	}

	/**
	 * The primary keys the transaction modified AND its in-window live rows — step 1 of every
	 * merge whose underlying stream is not in primary-key order. The window filter is applied
	 * here, unconditionally: whether the engine adds a residual Filter above the isolation
	 * scan depends on the underlying's handledFilters, which the isolation layer does not
	 * control.
	 *
	 * The modified keys come from a snapshot of the overlay's key index, taken before the
	 * live rows are read, so both halves describe the overlay as of the same moment.
	 *
	 * The caller has checked `state.overlayTable.query` exists.
	 */
	private async collectOverlayDelta(state: ConnectionOverlayState, filterInfo: FilterInfo): Promise<OverlayDelta> {
		const overlay = state.overlayTable;
		const pkIndices = this.getPrimaryKeyIndices();
		const tombstoneIndex = this.getTombstoneColumnIndex(overlay);
		const keyIndex = await resolveOverlayKeyIndex(state, pkIndices, () => this.makePkShadowKeyOf());
		const isStaged = keyIndex.snapshot();

		// NOTE: a read that finds the key index stale scans the overlay to rebuild it before
		// the candidates are read; if an invalidation-heavy pattern (INSERT OR IGNORE no-ops,
		// frequent savepoint rollbacks) shows up hot, fold the rebuild into the fallback scan.
		const matchesWindow = this.buildConstraintMatcher(filterInfo);
		const rows: Row[] = [];
		for await (const row of this.overlayCandidates(overlay, filterInfo, pkIndices, keyIndex)) {
			if (row[tombstoneIndex] === 1) continue;
			const dataRow = row.slice(0, tombstoneIndex);
			if (matchesWindow(dataRow)) rows.push(dataRow);
		}
		return { shadows: row => isStaged(pkIndices.map(i => row[i])), rows };
	}

	/**
	 * The overlay rows {@link collectOverlayDelta} filters: a superset of the staged rows the
	 * read's window admits, each at most once. Seeks of the overlay's same-named index when
	 * {@link planOverlayIndexSeeks} finds one that serves the read, so the read costs the same
	 * however much the transaction has staged; otherwise the full overlay scan (an index name
	 * the underlying minted, a range or module-specific plan, an unordered path, a
	 * semantic-ordering seek column), or when the plan has more seeks than the overlay has
	 * rows — a large `in (…)` key set against a small overlay, where each seek costs more than
	 * the few rows the scan would read. Either way the caller's tombstone skip and window match
	 * decide what the read returns, never the seek.
	 *
	 * Several seeks can reach one row (`in ('a', 'A')` under NOCASE), so their rows are
	 * deduplicated by the key index's primary-key encoding.
	 */
	private async *overlayCandidates(
		overlay: VirtualTable,
		filterInfo: FilterInfo,
		pkIndices: readonly number[],
		keyIndex: OverlayKeyIndex,
	): AsyncGenerator<Row> {
		const seeks = planOverlayIndexSeeks(filterInfo, overlay.tableSchema?.indexes, this.tableSchema?.columns);
		if (!seeks || seeks.length > keyIndex.size) {
			yield* overlay.query!(this.createFullScanFilterInfo());
			return;
		}
		if (seeks.length === 1) {
			yield* overlay.query!(seeks[0]);
			return;
		}
		const seen = new Set<string>();
		for (const seek of seeks) {
			for await (const row of overlay.query!(seek)) {
				const key = keyIndex.keyOf(pkIndices.map(i => row[i]));
				if (seen.has(key)) continue;
				seen.add(key);
				yield row;
			}
		}
	}

	/**
	 * The encoding the overlay's key index decides "same row?" with: the engine's ONE
	 * row-identity recipe (`makePkKeySerializer` -> `makePkIdentitySerializer`) — per-PK-column
	 * collation normalizer, semantic key transform for semantic-ordering types (TIMESPAN's
	 * groupKey, so a staged 'PT60M' shadows the committed 'PT1H' the backends store as one
	 * row), and NULL-grouping serialization (a synthesized all-columns PK does not force its
	 * members NOT NULL, so a NULL component is a value to tag, not a key to collapse). Never
	 * re-derive that recipe here: the key index decides "same row?" for the rows the overlay
	 * writer and the sync engine key by the same recipe, and a local copy drifting from it is
	 * exactly how the NULL-PK shadow collapse got in.
	 *
	 * An unpopulated schema yields no PK indices at all, so the key set is degenerate either
	 * way; keying every row alike beats throwing out of the serializer on a schema the
	 * underlying has not filled in yet.
	 *
	 * NOTE: built from this instance's `tableSchema`, and the rebuilt index is stored for the
	 * transaction. An instance connected before an ALTER that changes a key column's collation
	 * or position would store an index in the old encoding. No in-tree path does that
	 * (statements connect fresh instances; the long-lived callback instance never reads); if
	 * one appears, store the schema the index was keyed by and treat a mismatch as stale.
	 */
	private makePkShadowKeyOf(): PkKeyOf {
		return this.tableSchema
			? makePkKeySerializer(this.db, this.tableSchema)
			: () => '';
	}

	/**
	 * Determine the order the underlying scan emits, from the planner's typed access path.
	 *
	 * A `fullScan` (or a provably-empty plan) merges by primary key: every underlying module
	 * the isolation layer wraps emits an unbounded scan in primary-key order. That is a
	 * contract on the underlying, not an inference from any string — see
	 * docs/design-isolation-layer.md.
	 *
	 * `role` is authoritative over `name`: a descriptor with `role: 'primary'` IS the table's
	 * primary key however the module named it (an alias like `_primary_1`), so it merges by PK,
	 * in the direction its `reverse` flag states.
	 * An `unresolvedIndex` — a name the engine could not resolve to any index, with no
	 * module-supplied descriptor — cannot yield a comparator, so we fail loudly rather than
	 * silently merge by the wrong sort key. An `unorderedIndex` needs none: its plan claimed
	 * no order, so it merges as a set.
	 */
	private resolveScanIndex(filterInfo: FilterInfo): IndexScanInfo {
		const path = filterInfo.accessPath;
		if (!path) {
			throw new QuereusError(
				`IsolatedTable '${this.tableName}': FilterInfo carries no accessPath, so the ` +
				`underlying scan's sort order is unknown and the overlay cannot be merged. ` +
				`Build FilterInfo with the engine's makeFullScanFilterInfo/makeIndexEqSeekFilterInfo helpers.`,
				StatusCode.INTERNAL);
		}
		switch (path.kind) {
			case 'fullScan':
			case 'empty':
				return { type: 'primary', reverse: false };
			case 'index': {
				// A reversed scan (ORDER BY … DESC) emits the underlying stream in reverse of
				// the descriptor's declared key order; the merge must walk its sort key
				// reversed to interleave overlay rows correctly.
				const reverse = path.index.reverse === true;
				return path.index.role === 'primary'
					? { type: 'primary', reverse }
					: {
						type: 'secondary',
						indexName: path.index.name,
						columnIndices: path.index.keyColumns.map(c => c.columnIndex),
						keyColumns: path.index.keyColumns,
						reverse,
					};
			}
			case 'unresolvedIndex':
				throw new QuereusError(
					`IsolatedTable '${this.tableName}': the underlying module chose index ` +
					`'${path.indexName}', which the engine could not resolve against the table schema. ` +
					`A module that names an index anything other than '_primary_' or a schema index ` +
					`must return an 'indexDescriptor' from getBestAccessPlan (see docs/module-authoring.md).`,
					StatusCode.INTERNAL);
			case 'unorderedIndex':
				return { type: 'unordered' };
			default: {
				// A new AccessPath kind must extend this switch; never-assignment makes that a
				// compile error rather than a silent `undefined` return that would crash at the
				// `indexInfo.type` read in mergedQuery (noImplicitReturns is off in this package).
				const _exhaustive: never = path;
				throw new QuereusError(
					`IsolatedTable '${this.tableName}': unhandled accessPath kind '${(path as AccessPath).kind}'`,
					StatusCode.INTERNAL);
			}
		}
	}

	/**
	 * Adapts FilterInfo for the overlay table schema (which has an extra tombstone column).
	 * The constraints and index references remain the same since the overlay has matching indexes.
	 *
	 * The one mismatch is the index NAME. The underlying may drive its PK plan under a per-plan
	 * alias (e.g. `_primary_1`) that the overlay MemoryTable does not know — the overlay always
	 * names its PK index `_primary_`. When the access path is the primary key under such an
	 * alias, retarget the FilterInfo's index name to `_primary_` so the overlay re-plans it as a
	 * primary-key scan instead of failing to resolve a non-existent secondary index of that name.
	 * A genuine secondary scan (or the bare `_primary_`) is returned unchanged.
	 */
	private adaptFilterInfoForOverlay(filterInfo: FilterInfo): FilterInfo {
		// The merge reads the overlay's tombstone flag, primary key and window columns,
		// none of which the plan's `requiredColumns` names, and the overlay module is
		// configurable — so it is never told it may leave columns out.
		const { requiredColumns: _requiredColumns, ...wholeRows } = filterInfo;
		const path = wholeRows.accessPath;
		if (path?.kind === 'index' && path.index.role === 'primary' && path.index.name !== PRIMARY_INDEX_NAME) {
			return retargetFilterInfoIndex(wholeRows, PRIMARY_INDEX_NAME);
		}
		return wholeRows;
	}

	/**
	 * `filterInfo` for the underlying side of a merged read. The merge reads every
	 * underlying row's primary key (to drop the rows the overlay shadows) and its sort key
	 * (to interleave the overlay's rows), so those columns join the plan's
	 * `requiredColumns` before it reaches the module beneath — see docs/module-authoring.md
	 * § "Required columns". Unchanged when the field is absent (every column).
	 */
	private underlyingFilterInfoForMerge(filterInfo: FilterInfo, sortKeyColumns: readonly number[]): FilterInfo {
		const required = filterInfo.requiredColumns;
		if (!required) return filterInfo;
		const widened = new Set(required);
		for (const index of this.getPrimaryKeyIndices()) widened.add(index);
		for (const index of sortKeyColumns) widened.add(index);
		return widened.size === required.size ? filterInfo : { ...filterInfo, requiredColumns: widened };
	}

	/**
	 * Builds the window predicate for the overlay side of a merged read.
	 *
	 * Both merged paths need it, for the same reason: the overlay's stream is not bound by
	 * the constraints the underlying negotiated. A merged secondary read gathers a superset
	 * of the window's staged rows (a full overlay scan, or seeks that ignore trailing bounds
	 * and extra `in (…)` values); a merged primary read hands the overlay the underlying's
	 * FilterInfo. Neither request was negotiated with the overlay module, which may legally
	 * answer either with any superset. Either way this predicate re-applies
	 * the pushed constraints that the underlying's index seek enforces on its own stream.
	 *
	 * Returns the shared {@link MATCH_ALL_ROWS} when the scan pushes no window, so callers
	 * can skip the per-row call entirely on the full-scan path.
	 *
	 * Interpretation follows the plan kind:
	 * - `scan` pushes no window — everything matches.
	 * - `eqSeek` / `rangeSeek` / `prefixRangeSeek` carry one genuine (column, op, value)
	 *   triple per constraint entry; EQ values on one column form an IN set (the row
	 *   equals ANY of them), while range bounds all AND together.
	 * - `multiSeek` carries `inCount` whole keys, one EQ entry per key column, decoded by
	 *   {@link buildMultiSeekWindowMatcher}: the row must equal one key, which a set per
	 *   column would overshoot for a key list that is not a cross product.
	 * - `multiRangeSeek` constraint entries are positional placeholders (every arg is
	 *   stamped GE); the real OR-of-ranges lives in the idxStr `rangeOps` parameters,
	 *   decoded by {@link buildMultiRangeWindowMatcher}.
	 * - `moduleSeek` (over an `index` or an `unorderedIndex` path) carries the filters the
	 *   module listed, which are a CONJUNCTION: every EQ value and every range bound must
	 *   hold. `a = 1 and a = 2` admits nothing, as the module's own stream does.
	 *
	 * Comparisons run through {@link constraintComparator} — the index key column's
	 * collation, or the declared type's `compare` for a semantic-ordering column — with
	 * seek semantics for NULL: a NULL operand or a NULL row value never matches,
	 * mirroring what an index seek returns. Operators the matcher does not interpret
	 * (LIKE, MATCH, ...) are ignored — that can only let through rows a residual Filter
	 * above still removes, never drop rows.
	 */
	private buildConstraintMatcher(filterInfo: FilterInfo): (row: Row) => boolean {
		const path = filterInfo.accessPath;
		// Only index paths reach a merge that consults the window (resolveScanIndex gates
		// on the access path first); an ordering-only walk pushes no window.
		if ((path?.kind !== 'index' && path?.kind !== 'unorderedIndex') || path.plan === 'scan') {
			return MATCH_ALL_ROWS;
		}
		const index = path.kind === 'index' ? path.index : undefined;
		if (path.plan === 'multiRangeSeek') {
			return this.buildMultiRangeWindowMatcher(filterInfo, index);
		}
		if (path.plan === 'multiSeek') {
			const keyMatcher = this.buildMultiSeekWindowMatcher(filterInfo, index);
			if (keyMatcher) return keyMatcher;
		}
		const conjunctive = path.plan === 'moduleSeek';
		// A module-listed filter was accepted by the planner only when its collation equals
		// the index key column's — BINARY when the index does not describe the column — so the
		// window reproduces the predicate exactly under that collation, never the table's.
		const fallbackCollation = (columnIndex: number): string | undefined =>
			conjunctive ? undefined : this.tableSchema?.columns[columnIndex]?.collation;

		interface ColumnWindow {
			compare: (a: SqlValue, b: SqlValue) => number;
			/** Equality values that form an IN set (any one may match). */
			eqValues: SqlValue[];
			/** Comparisons that must all hold. */
			bounds: { op: IndexConstraintOp; value: SqlValue }[];
		}
		const windows = new Map<number, ColumnWindow>();
		const windowFor = (columnIndex: number): ColumnWindow => {
			let window = windows.get(columnIndex);
			if (!window) {
				const compare = this.constraintComparator(columnIndex, index, fallbackCollation(columnIndex));
				window = { compare, eqValues: [], bounds: [] };
				windows.set(columnIndex, window);
			}
			return window;
		};

		for (const { constraint, argvIndex } of filterInfo.constraints) {
			if (argvIndex <= 0) continue;
			const value = filterInfo.args[argvIndex - 1];
			switch (constraint.op) {
				case IndexConstraintOp.EQ:
					if (conjunctive) {
						windowFor(constraint.iColumn).bounds.push({ op: constraint.op, value });
					} else {
						windowFor(constraint.iColumn).eqValues.push(value);
					}
					break;
				case IndexConstraintOp.GT:
				case IndexConstraintOp.GE:
				case IndexConstraintOp.LT:
				case IndexConstraintOp.LE:
					windowFor(constraint.iColumn).bounds.push({ op: constraint.op, value });
					break;
				default:
					break; // uninterpreted op — see doc comment
			}
		}

		if (windows.size === 0) return MATCH_ALL_ROWS;
		const entries = [...windows.entries()];

		return (row: Row): boolean => {
			for (const [columnIndex, window] of entries) {
				const rowValue = row[columnIndex];
				if (rowValue === null) return false;
				if (window.eqValues.length > 0
					&& !window.eqValues.some(v => v !== null && window.compare(rowValue, v) === 0)) {
					return false;
				}
				for (const { op, value } of window.bounds) {
					if (value === null || !satisfiesBound(window.compare(rowValue, value), op)) {
						return false;
					}
				}
			}
			return true;
		};
	}

	/**
	 * Window matcher for a `multiSeek`: its EQ entries are `inCount` keys of `seekWidth`
	 * values each, flattened in key order, and a row is in the window when it equals one
	 * whole key. Reading the values as a set per column instead would admit their cross
	 * product: exact for a composite `in (…)` (whose keys are that cross product), but not
	 * for the key list of an OR of whole keys, `(a = 1 and b = 10) or (a = 2 and b = 20)`,
	 * which must not admit `(1, 20)` — and whose OR the planner consumes, so no Filter above
	 * would remove it.
	 *
	 * Undefined when the entries do not group into keys over one column list; the caller
	 * then falls back to the per-column reading.
	 */
	private buildMultiSeekWindowMatcher(filterInfo: FilterInfo, index: IndexDescriptor | undefined): ((row: Row) => boolean) | undefined {
		const entries = filterInfo.constraints.filter(c => c.argvIndex > 0);
		const width = parseInt(decodeIdxStr(filterInfo.idxStr)?.params.get('seekWidth') ?? '1', 10);
		if (!(width >= 1) || entries.length === 0 || entries.length % width !== 0) return undefined;
		const columns = entries.slice(0, width).map(e => e.constraint.iColumn);
		const groupsByColumns = entries.every((e, i) =>
			e.constraint.op === IndexConstraintOp.EQ && e.constraint.iColumn === columns[i % width]);
		if (!groupsByColumns) return undefined;

		const comparators = columns.map(col =>
			this.constraintComparator(col, index, this.tableSchema?.columns[col]?.collation));
		const keys: SqlValue[][] = [];
		for (let k = 0; k < entries.length; k += width) {
			const key = entries.slice(k, k + width).map(e => filterInfo.args[e.argvIndex - 1]);
			if (!key.some(v => v === null)) keys.push(key);
		}
		// NOTE: tries every key per staged row. If a wide key list over many staged rows shows
		// up in profiles, sort the keys under `comparators` and binary-search instead.
		return (row: Row): boolean => {
			const values = columns.map(col => row[col]);
			if (values.some(v => v === null)) return false;
			return keys.some(key => key.every((v, i) => comparators[i](values[i], v) === 0));
		};
	}

	/**
	 * Window matcher for a `multiRangeSeek` — an OR of ranges over the index's leading
	 * key column. The FilterInfo's constraint entries are positional placeholders for
	 * this plan kind, so the ranges are decoded from the idxStr `rangeCount`/`rangeOps`
	 * parameters exactly as the memory module's scan-plan builder does.
	 */
	private buildMultiRangeWindowMatcher(filterInfo: FilterInfo, index: IndexDescriptor | undefined): (row: Row) => boolean {
		const keyColumn = index?.keyColumns[0];
		const spec = decodeIdxStr(filterInfo.idxStr);
		if (!keyColumn || !spec) return () => true;

		interface Bound { strict: boolean; value: SqlValue }
		const rangeCount = parseInt(spec.params.get('rangeCount') ?? '0', 10);
		const rangeOpsList = (spec.params.get('rangeOps') ?? '').split(',');
		const { args } = filterInfo;
		const ranges: { lower?: Bound; upper?: Bound }[] = [];
		let argIdx = 0;
		for (let i = 0; i < rangeCount; i++) {
			const range: { lower?: Bound; upper?: Bound } = {};
			for (const op of (rangeOpsList[i] ?? '').split(':')) {
				if (op === 'gt' || op === 'ge') {
					range.lower = { strict: op === 'gt', value: args[argIdx++] };
				} else if (op === 'lt' || op === 'le') {
					range.upper = { strict: op === 'lt', value: args[argIdx++] };
				}
			}
			ranges.push(range);
		}
		if (ranges.length === 0) return () => true;

		const columnIndex = keyColumn.columnIndex;
		const compare = this.constraintComparator(columnIndex, index, this.tableSchema?.columns[columnIndex]?.collation);
		return (row: Row): boolean => {
			const rowValue = row[columnIndex];
			if (rowValue === null) return false;
			return ranges.some(({ lower, upper }) => {
				if (lower) {
					if (lower.value === null) return false;
					const cmp = compare(rowValue, lower.value);
					if (lower.strict ? cmp <= 0 : cmp < 0) return false;
				}
				if (upper) {
					if (upper.value === null) return false;
					const cmp = compare(rowValue, upper.value);
					if (upper.strict ? cmp >= 0 : cmp > 0) return false;
				}
				return true;
			});
		};
	}

	/**
	 * Comparison function for a window-matcher column, matching the comparison the
	 * scanned module applies to its OWN stream (`StoreTableScan.matchesFilters`, the
	 * memory backend's typed BTree): a column whose declared logical type carries
	 * SEMANTIC ordering (TIMESPAN, JSON — see docs/types.md "Semantic ordering") ranks
	 * by the type's `compare`; every other column by storage class + collation. The
	 * collation is the index key column's declared one when `index` describes the column
	 * (the seek's own window follows the index collation), else `fallbackCollation` — the
	 * caller's choice, since it depends on the plan kind — else BINARY.
	 *
	 * The typed arm is a CORRECTNESS requirement, not a refinement: the underlying
	 * claimed the window's filters HANDLED, so no residual Filter survives above this
	 * merge to re-check an overlay row it lets through or drops. Under a plain text
	 * compare a `d > 'PT1H'` window admits a staged 'PT1M' and rejects a staged
	 * 'PT180M' — both inversions the type's `compare` exists to remove
	 * (`store-semantic-index-window-overlay` in isolation-layer.spec.ts).
	 *
	 * NOTE: this restates, in a second package, the rule `StoreTableScan.matchesFilters`
	 * applies to committed rows — "semantic-ordering type ⇒ the type's compare, else
	 * storage class + collation". Two comparison dimensions keep the duplication cheap; if
	 * a third ever appears, promote the pair to one shared helper in the engine rather than
	 * adding a third arm here.
	 */
	private constraintComparator(
		columnIndex: number,
		index: IndexDescriptor | undefined,
		fallbackCollation: string | undefined,
	): (a: SqlValue, b: SqlValue) => number {
		const name = index?.keyColumns.find(kc => kc.columnIndex === columnIndex)?.collation ?? fallbackCollation;
		const collation = name ? this.collationResolver(name) : BINARY_COLLATION;
		const logicalType = this.tableSchema?.columns[columnIndex]?.logicalType;
		return hasSemanticOrdering(logicalType)
			? createTypedComparator(logicalType, collation)
			: (a: SqlValue, b: SqlValue) => compareSqlValuesFast(a, b, collation);
	}

	/**
	 * Queries the overlay table and converts rows to MergeEntry format, sorted by `compareSortKey`.
	 *
	 * Uses the same FilterInfo as the underlying query, which fixes the rows but not their
	 * order: the merge follows the underlying's key order and walk direction, and the overlay
	 * emits in its own. Sorting here keeps merge correctness independent of that order, as
	 * {@link mergedSecondaryIndexQuery} does for its overlay rows. Only the primary-key merge
	 * reads the overlay this way, so each entry's sort key is its primary key.
	 *
	 * The window is re-applied here rather than trusted: `filterInfo` was negotiated with
	 * the UNDERLYING module, and the engine dropped the residual on the underlying's claim,
	 * but the OVERLAY module never claimed anything. A module is entitled to answer a seek
	 * it cannot serve with any superset of the requested rows — up to the whole table — so a
	 * host-supplied scan-only `IsolationConfig.overlay` would otherwise merge staged rows
	 * from outside the query's window into the answer. This is the same re-check
	 * {@link mergedSecondaryIndexQuery} runs over its overlay candidates, and a no-op
	 * (the identity matcher) for the full-scan reads the default memory overlay serves.
	 *
	 * Tombstones bypass the window deliberately: a tombstone carries null non-PK columns, so
	 * a window over a non-key column would reject it, and an out-of-window tombstone is inert
	 * anyway — it can only shadow a PK the underlying stream does not carry.
	 */
	private async *queryOverlayAsMergeEntries(
		overlay: VirtualTable,
		filterInfo: FilterInfo,
		compareSortKey: SortKeyComparator
	): AsyncGenerator<MergeEntry> {
		if (!overlay.query) {
			return;
		}

		const pkIndices = this.getPrimaryKeyIndices();
		const tombstoneIndex = this.getTombstoneColumnIndex(overlay);
		const matchesWindow = this.buildConstraintMatcher(filterInfo);
		const entries: MergeEntry[] = [];

		// Query overlay with the same filter constraints
		for await (const overlayRow of overlay.query(filterInfo)) {
			const isTombstone = overlayRow[tombstoneIndex] === 1;
			const pk = pkIndices.map(i => overlayRow[i]);

			if (isTombstone) {
				entries.push(createTombstone(pk));
			} else {
				// Remove the tombstone column from the row before yielding
				const dataRow = overlayRow.slice(0, tombstoneIndex);
				if (matchesWindow !== MATCH_ALL_ROWS && !matchesWindow(dataRow)) continue;
				entries.push(createMergeEntry(dataRow, pk));
			}
		}

		// NOTE: reads every staged row in the window before the merge yields anything, so a
		// merged scan under a `limit` no longer stops the overlay read early. Measured on a
		// memory underlying with every row staged: a `limit 1` scan takes about 3 ms at 1,000
		// staged rows and 60 ms at 50,000, growing linearly. If a transaction that large reads
		// this way repeatedly, restore the lazy read for a forward walk over an underlying
		// with no `comparePrimaryKey`, whose fallback comparator matches a memory overlay's order.
		entries.sort((a, b) => compareSortKey(a.sortKey, b.sortKey));
		yield* entries;
	}

	/**
	 * Builds the merge configuration using this table's key functions.
	 *
	 * For primary key scans: compare by PK
	 * For secondary index scans: compare by (indexKey, PK) using underlying's comparator
	 * Either way, a reversed walk negates the sort key comparator.
	 *
	 * @param indexInfo Which index is being scanned, and in which direction.
	 */
	private buildMergeConfig(indexInfo: Exclude<IndexScanInfo, { type: 'unordered' }>): MergeConfig {
		const pkIndices = this.getPrimaryKeyIndices();

		const extractPK = (row: Row) => pkIndices.map(i => row[i]);
		const comparePK = this.getComparePK();

		if (indexInfo.type === 'primary') {
			// Primary key scan - sort key equals PK, so the sort key functions default to the
			// PK's unless a reversed walk needs the comparator negated.
			return indexInfo.reverse
				? { extractPK, comparePK, compareSortKey: reverseComparator(comparePK) }
				: { extractPK, comparePK };
		}

		// Secondary index scan - sort key is (indexKey, PK)
		const indexColIndices = indexInfo.columnIndices;
		const extractSortKey = (row: Row): SqlValue[] => {
			const indexKey = indexColIndices.map(i => row[i]);
			const pk = pkIndices.map(i => row[i]);
			return [...indexKey, ...pk];
		};

		// Prefer the underlying table's per-column index comparators — both the memory
		// and store backends supply them, each stating its own physical index order
		// (the store's per-column key collations included). When the underlying exposes
		// none for this index (always the case for a module-minted synthetic name),
		// derive them from the descriptor's key columns so a DESC or collated key
		// column still merges in the underlying's emission order rather than a
		// BINARY-ascending guess.
		const indexComparators = this.underlyingTable.getIndexComparator?.(indexInfo.indexName)
			?? this.buildDescriptorComparators(indexInfo.keyColumns);
		const forwardCompareSortKey = this.buildCompareSortKey(indexColIndices.length, comparePK, indexComparators);
		// A reversed scan emits the whole (indexKey, PK) sort key in reverse — including
		// the PK tie-break within an equal index-key group — so negate the entire
		// comparator. That makes the step-2 overlay sort descend and the step-3 merge's
		// `compareSortKey(oKey, uKey) <= 0` walk yield overlay rows while they sort at or
		// before the underlying row under the reversed order.
		const compareSortKey = indexInfo.reverse
			? reverseComparator(forwardCompareSortKey)
			: forwardCompareSortKey;

		return {
			extractPK,
			comparePK,
			extractSortKey,
			compareSortKey,
		};
	}

	/**
	 * Per-PK-column comparison functions and sort directions for this table's current
	 * schema, resolved against THIS database's collation registry (so
	 * `db.registerCollation` names participate) rather than the process-global built-in
	 * trio. See {@link makePkKeyShape} for what each comparator is.
	 *
	 * Memoized on the schema object so comparator construction — and the per-call
	 * {@link keysEqual} — never re-resolves per row.
	 */
	private getPkKeyShape(): PkKeyShape {
		return this.getPkShapeEntry().shape;
	}

	/** The collation-aware / semantic-ordering "same logical key" test for this schema. */
	private getPkEquals(): PkEquals {
		return this.getPkShapeEntry().equals;
	}

	private getPkShapeEntry(): { shape: PkKeyShape; equals: PkEquals } {
		const schema = this.tableSchema;
		if (!schema) return EMPTY_PK_SHAPE_ENTRY;
		if (this.pkShapeCache?.schema !== schema) {
			const shape = makePkKeyShape(schema, this.collationResolver);
			this.pkShapeCache = { schema, shape, equals: pkEqualsFromShape(shape) };
		}
		return this.pkShapeCache;
	}

	/**
	 * Gets the primary key comparator, preferring the underlying table's comparator.
	 */
	private getComparePK(): (a: SqlValue[], b: SqlValue[]) => number {
		// Use underlying table's comparator if available for consistent ordering
		if (this.underlyingTable.comparePrimaryKey) {
			return this.underlyingTable.comparePrimaryKey.bind(this.underlyingTable);
		}

		// Fallback to default comparator. Compare under each PK column's declared
		// collation (e.g. NOCASE), not BINARY, and in its declared direction: the merge
		// aligns overlay and underlying entries by this comparator to decide shadowing,
		// and the underlying store keys rows both collation-aware and DESC-aware. A
		// binary comparator would treat a case-only-updated overlay row ('APPLE') and
		// the underlying row it shadows ('apple') as distinct keys; an ascending one
		// walks a `primary key (k desc)` table against its scan order. Either way both
		// rows surface in a scan instead of the overlay shadowing the underlying.
		// A semantic-ordering member compares through its type's `compare` — both the
		// memory table's typed BTree and the store's groupKey-transformed key bytes
		// emit in that order, and its equality is what shadowing needs ('PT1H' ≡ 'PT60M').
		const { compares, directions } = this.getPkKeyShape();
		return (a: SqlValue[], b: SqlValue[]) => {
			for (let i = 0; i < a.length; i++) {
				const compare = compares[i];
				const cmp = compare
					? compare(a[i], b[i])
					: compareSqlValuesFast(a[i], b[i], BINARY_COLLATION);
				if (cmp !== 0) return directions[i] ? -cmp : cmp;
			}
			return 0;
		};
	}

	/**
	 * Per-column comparators derived from an index descriptor's key columns — the
	 * fallback when the underlying exposes no `getIndexComparator` for the index
	 * (always the case for a module-minted synthetic name; a store-backed index scan
	 * now supplies its own comparators via `StoreTableScan.getIndexComparator`, so
	 * this fallback no longer decides its merge order). Honors each key column's
	 * declared direction and collation so the merge walks the underlying's emission
	 * order. NOTE: a key column with no descriptor collation falls back to BINARY,
	 * not the table column's declared collation — widening that would also change
	 * merge order for memory-backed tables, whose index BTrees genuinely order by
	 * `specCol.collation ?? BINARY`.
	 */
	private buildDescriptorComparators(keyColumns: readonly IndexKeyColumn[]): ((a: SqlValue, b: SqlValue) => number)[] {
		return keyColumns.map(kc => {
			// A semantic-ordering key column merges by the type's `compare` — the order
			// both backends emit such a column in (typed BTree / groupKey key bytes).
			const logicalType = this.tableSchema?.columns[kc.columnIndex]?.logicalType;
			const collation = kc.collation ? this.collationResolver(kc.collation) : BINARY_COLLATION;
			const compare = hasSemanticOrdering(logicalType)
				? createTypedComparator(logicalType, collation)
				: (a: SqlValue, b: SqlValue) => compareSqlValuesFast(a, b, collation);
			return (a: SqlValue, b: SqlValue) => {
				const cmp = compare(a, b);
				return kc.desc ? -cmp : cmp;
			};
		});
	}

	/**
	 * Builds a sort key comparator for secondary index scans.
	 *
	 * Compares by index key columns first (using per-column comparators that
	 * incorporate DESC ordering and collation), then by PK columns.
	 */
	private buildCompareSortKey(
		indexKeyLength: number,
		comparePK: (a: SqlValue[], b: SqlValue[]) => number,
		indexComparators?: ((a: SqlValue, b: SqlValue) => number)[]
	): (a: SqlValue[], b: SqlValue[]) => number {
		return (a: SqlValue[], b: SqlValue[]) => {
			// Compare index key portion first
			for (let i = 0; i < indexKeyLength; i++) {
				const cmp = indexComparators?.[i]
					? indexComparators[i](a[i], b[i])
					: compareSqlValues(a[i], b[i]);
				if (cmp !== 0) return cmp;
			}

			// Index keys equal - compare PK portion
			const pkA = a.slice(indexKeyLength);
			const pkB = b.slice(indexKeyLength);
			return comparePK(pkA, pkB);
		};
	}

	/**
	 * Gets the index of the tombstone column in overlay rows.
	 */
	private getTombstoneColumnIndex(overlay: VirtualTable): number {
		const schema = overlay.tableSchema;
		if (!schema) {
			throw new Error('Overlay table has no schema');
		}
		const idx = schema.columnIndexMap.get(this.tombstoneColumn.toLowerCase());
		if (idx === undefined) {
			throw new Error(`Tombstone column '${this.tombstoneColumn}' not found in overlay schema`);
		}
		return idx;
	}

	/**
	 * Gets the primary key column indices from the underlying table schema.
	 */
	getPrimaryKeyIndices(): number[] {
		const schema = this.tableSchema;
		if (!schema) return [];
		return schema.primaryKeyDefinition.map(pkDef => pkDef.index);
	}

	/**
	 * Coerce each cell to its declared column logical type before PK extraction and
	 * conflict detection — the same step StoreTable.coerceRow / MemoryTableManager.performInsert
	 * run. Without it, an ON CONFLICT insert whose proposed key is a different storage class than
	 * the stored key (TEXT '1' into an INTEGER key holding 1) probes the underlying with the
	 * un-coerced key, misses the committed row, and stages the proposed row instead of updating
	 * the existing one (bug-store-isolation-upsert-affinity-coerced-pk).
	 */
	private coerceRow(row: Row): Row {
		return coerceRowToSchema(row, this.tableSchema!.columns, `${this.schemaName}.${this.tableName}`);
	}

	// ==================== Write Operations ====================

	/**
	 * Performs INSERT, UPDATE, or DELETE on the overlay.
	 * Changes are not visible to underlying until commit.
	 *
	 * The overlay is created lazily on first write, using schema from the underlying table.
	 */
	async update(args: UpdateArgs): Promise<UpdateResult> {
		// A poisoned overlay (cross-connection ALTER or DROP TABLE) cannot accept further
		// writes — it can never be flushed. Error before staging anything.
		this.assertOverlayUsable();

		// Ensure connection is registered for transaction coordination
		await this.ensureConnection();

		// Lazily create overlay on first write
		const overlay = await this.ensureOverlay();

		// Mark that we have changes
		this.setHasChanges(true);

		const { operation, values, oldKeyValues } = args;
		const tombstoneIndex = this.getTombstoneColumnIndex(overlay);

		// The DML executor converts every row to declared column types at the top of
		// the pipeline and says so via `preCoerced` — then `values` is already in
		// declared form, must NOT be converted again (JSON's `parse` is not
		// idempotent for a JSON-string scalar: `'"hello"'` parses to the native JS
		// string `"hello"`, and re-parsing that bare string throws), and the flag is
		// forwarded on every overlay data write below so the overlay's own memory
		// module skips its pass too.
		//
		// A direct API caller that leaves the flag unset still hands us raw values:
		// convert them here — conflict detection needs the declared form (probing the
		// overlay/underlying by an un-coerced PK, e.g. TEXT '1' against a stored
		// INTEGER 1, misses the existing row entirely —
		// bug-store-isolation-upsert-affinity-coerced-pk) — but keep the OVERLAY
		// write raw in that case (the overlay converts on its own write, and
		// handing it the converted row without `preCoerced` would convert twice).
		const coercedValues = values ? (args.preCoerced ? values : this.coerceRow(values)) : values;

		// Resolve the effective PK-level action once so the wrapped overlay vtab
		// agrees with the overlay's decision. Per-UC defaults are applied inside
		// checkMergedUniqueConstraints, since each UC may declare its own action.
		//
		// NOTE: the overlay also enforces UNIQUE, under this PK action rather than the UC's
		// own. Harmless while checkMergedUniqueConstraints catches the conflict first on
		// every write path; if a path ever skips it, the overlay would report the wrong action.
		const effectiveOR = args.onConflict ?? resolvePkDefaultConflict(this.tableSchema!);
		// `changedColumns` stays behind: it does not name the overlay's private columns, so an
		// overlay module that writes only the listed columns would miss them. The overlay row
		// carries the list instead (see `changed-columns.ts`).
		const argsForOverlay: UpdateArgs = { ...args, onConflict: effectiveOR, changedColumns: undefined };

		switch (operation) {
			case 'insert': {
				const pkIndices = this.getPrimaryKeyIndices();
				const pk = coercedValues ? pkIndices.map(i => coercedValues[i]) : undefined;
				// Secondary-UNIQUE REPLACE evictions surfaced via `evictedRows`.
				const evicted: Row[] = [];

				// Captured when OR REPLACE displaces a row that lives only in the
				// underlying store — surfaced as `replacedRow` so the DML executor
				// fires ON DELETE cascades for the displaced parent.
				let replacedUnderlyingRow: Row | undefined;

				if (pk) {
					const existingRow = await this.getOverlayRow(overlay, pk);
					if (existingRow && existingRow[tombstoneIndex] === 1) {
						// Convert tombstone to regular row (delete then re-insert same PK).
						// Run the same merged non-PK UNIQUE check the normal insert path runs
						// (~below) before writing — otherwise a revived row that collides on a
						// secondary UNIQUE is flushed with trustedWrite (store skips its re-check),
						// yielding an opaque INTERNAL error at commit or silent corruption.
						// selfPks = [pk] excludes this row's own PK from conflict detection.
						const ucResult = await this.checkMergedUniqueConstraints(
							overlay, coercedValues!, [pk], tombstoneIndex, args.onConflict, evicted);
						if (ucResult !== null) return ucResult;

						const overlayRow = toOverlayRow(values ?? [], null);
						const result = await this.writeOverlay(overlay, {
							operation: 'update',
							values: overlayRow,
							oldKeyValues: pk,
							onConflict: effectiveOR,
							preCoerced: args.preCoerced,
						});
						const stripped = this.stripTombstoneFromResult(result, tombstoneIndex);
						return this.attachEvicted(stripped, evicted, tombstoneIndex);
					}

					if (existingRow) {
						// Live row already in overlay for this PK. Resolve against any column-level
						// PK defaultConflict; ABORT/FAIL/ROLLBACK short-circuit with a table-named
						// constraint error, IGNORE/REPLACE fall through to overlay.update().
						const effective = effectiveOR ?? ConflictResolution.ABORT;
						if (effective === ConflictResolution.ABORT
							|| effective === ConflictResolution.FAIL
							|| effective === ConflictResolution.ROLLBACK) {
							return {
								status: 'constraint',
								constraint: 'unique',
								message: `UNIQUE constraint failed: ${this.tableName} PK.`,
								existingRow: existingRow.slice(0, tombstoneIndex) as Row,
								onConflict: effective,
							};
						}
						// A PK REPLACE still owes every secondary UNIQUE its own action against
						// the merged view: the overlay's memory module only sees overlay rows,
						// and the flush writes trusted (no store-side re-check).
						if (effective === ConflictResolution.REPLACE) {
							const ucResult = await this.checkMergedUniqueConstraints(
								overlay, coercedValues!, [pk], tombstoneIndex, args.onConflict, evicted);
							if (ucResult !== null) return ucResult;
						}
					}

					if (!existingRow) {
						// No overlay entry — check underlying for PK conflict
						const pkOutcome = await this.checkMergedPKConflict(overlay, pk, tombstoneIndex, args.onConflict);
						if (pkOutcome.terminating) return pkOutcome.terminating;
						replacedUnderlyingRow = pkOutcome.replacedUnderlyingRow;

						// Check non-PK UNIQUE constraints against merged view
						const ucResult = await this.checkMergedUniqueConstraints(overlay, coercedValues!, [pk], tombstoneIndex, args.onConflict, evicted);
						if (ucResult !== null) return ucResult;
					}
				}

				const overlayRow = toOverlayRow(values ?? [], null);
				const result = await this.writeOverlay(overlay, {
					...argsForOverlay,
					values: overlayRow,
				});
				const stripped = this.stripTombstoneFromResult(result, tombstoneIndex);
				return this.attachEvicted(this.attachReplacedUnderlying(stripped, replacedUnderlyingRow), evicted, tombstoneIndex);
			}

			case 'update': {
				// For updates, we need to handle the case where the row exists in:
				// 1. Overlay only (previous insert) - update the overlay row
				// 2. Underlying only - insert into overlay with new values
				// 3. Both (previous update) - update the overlay row

				const pkIndices = this.getPrimaryKeyIndices();
				const targetPK = oldKeyValues ?? (coercedValues ? pkIndices.map(i => coercedValues[i]) : undefined);

				if (!targetPK || !values) {
					throw new Error('UPDATE requires oldKeyValues or values with primary key');
				}

				const existingOverlayRow = await this.getOverlayRow(overlay, targetPK);
				// Secondary-UNIQUE REPLACE evictions surfaced via `evictedRows`.
				const evicted: Row[] = [];

				if (existingOverlayRow) {
					const newPK = pkIndices.map(i => coercedValues![i]);
					const pkChanged = !this.keysEqual(targetPK, newPK);

					if (pkChanged) {
						// PK is changing: check for conflicts at the new PK, then tombstone the old
						// overlay slot and insert a fresh row at the new PK so the underlying row
						// at targetPK is shadowed (tombstoned) after flush.
						const pkOutcome = await this.checkMergedPKConflict(overlay, newPK, tombstoneIndex, args.onConflict);
						if (pkOutcome.terminating) return pkOutcome.terminating;

						const ucResult = await this.checkMergedUniqueConstraints(overlay, coercedValues!, [targetPK, newPK], tombstoneIndex, args.onConflict, evicted);
						if (ucResult !== null) return ucResult;

						await this.restageAsTombstone(overlay, targetPK, tombstoneIndex);
						// Reuse a tombstone already at newPK (a PK freed earlier in this txn)
						// instead of colliding with it — see writeRelocatedRow.
						const result = await this.writeRelocatedRow(overlay, newPK, toOverlayRow(values, null), tombstoneIndex, effectiveOR, args.preCoerced);
						const stripped = this.stripTombstoneFromResult(result, tombstoneIndex);
						return this.attachEvicted(this.attachReplacedUnderlying(stripped, pkOutcome.replacedUnderlyingRow), evicted, tombstoneIndex);
					}

					// Same PK — update the overlay row in place. The overlay's memory module
					// only sees overlay rows and the flush writes trusted, so a changed
					// UNIQUE-relevant column owes the merged check first, under the
					// statement's own OR (each UC then falls back to its own default) — never
					// the PK-folded `argsForOverlay.onConflict`. Gated because the merged
					// check costs, per UC, an overlay lookup and a committed-side lookup
					// that an update leaving those columns alone does not need. A
					// tombstoned target is never gated: the write revives it, and its stale
					// values (a deleted overlay row keeps them) may since have been claimed
					// by another row.
					const reviving = existingOverlayRow[tombstoneIndex] === 1;
					if (reviving || this.uniqueColumnsChanged(existingOverlayRow.slice(0, tombstoneIndex), coercedValues!)) {
						const ucResult = await this.checkMergedUniqueConstraints(overlay, coercedValues!, [targetPK], tombstoneIndex, args.onConflict, evicted);
						if (ucResult !== null) return ucResult;
					}
					// The PK-folded action handed to the overlay is now inert: a same-PK
					// update cannot conflict on the PK, and the merged check above has
					// already cleared (or REPLACE-tombstoned) every live UNIQUE conflict.
					const changed = reviving ? null : unionChangedColumns(
						existingOverlayRow[changedColumnsIndex(tombstoneIndex)], this.encodeChangedColumns(args.changedColumns));
					const result = await this.writeOverlay(overlay, {
						...argsForOverlay,
						values: toOverlayRow(values, changed),
						oldKeyValues: targetPK,
					});
					const stripped = this.stripTombstoneFromResult(result, tombstoneIndex);
					return this.attachEvicted(stripped, evicted, tombstoneIndex);
				} else {
					// Insert new overlay row (shadows underlying) — check underlying conflicts first
					const newPK = pkIndices.map(i => coercedValues![i]);
					const pkChanged = !this.keysEqual(targetPK, newPK);

					let replacedUnderlyingRow: Row | undefined;
					if (pkChanged) {
						const pkOutcome = await this.checkMergedPKConflict(overlay, newPK, tombstoneIndex, args.onConflict);
						if (pkOutcome.terminating) return pkOutcome.terminating;
						replacedUnderlyingRow = pkOutcome.replacedUnderlyingRow;
					}

					// A PK change relocates the row and always owes the merged check; a same-PK
					// update is gated like the staged-row arm above (see committedRowOwesUniqueCheck).
					const checked = pkChanged || await this.committedRowOwesUniqueCheck(targetPK, coercedValues!);
					if (checked) {
						const selfPks: SqlValue[][] = pkChanged ? [targetPK, newPK] : [targetPK];
						const ucResult = await this.checkMergedUniqueConstraints(overlay, coercedValues!, selfPks, tombstoneIndex, args.onConflict, evicted);
						if (ucResult !== null) return ucResult;
					}

					// For PK-change updates, tombstone the old PK so the underlying row is deleted at flush
					if (pkChanged) {
						await this.insertTombstoneForPK(overlay, targetPK, tombstoneIndex);
					}

					// On a PK-change, reuse a tombstone already at newPK (a PK freed earlier
					// in this txn) instead of colliding with it — see writeRelocatedRow.
					// A same-PK update has no overlay row at newPK (=== targetPK), so the
					// helper's insert path matches the prior behavior.
					const overlayRow = toOverlayRow(values, pkChanged ? null : this.encodeChangedColumns(args.changedColumns));
					const result = pkChanged
						? await this.writeRelocatedRow(overlay, newPK, overlayRow, tombstoneIndex, effectiveOR, args.preCoerced)
						: checked
							? await this.writeOverlay(overlay, { operation: 'insert', values: overlayRow, onConflict: effectiveOR, preCoerced: args.preCoerced })
							: await this.writeUncheckedCommittedRow(overlay, overlayRow, coercedValues!, targetPK, tombstoneIndex, args, effectiveOR, evicted);
					const stripped = this.stripTombstoneFromResult(result, tombstoneIndex);
					return this.attachEvicted(this.attachReplacedUnderlying(stripped, replacedUnderlyingRow), evicted, tombstoneIndex);
				}
			}

			case 'delete': {
				// For deletes, insert a tombstone into overlay
				const pkIndices = this.getPrimaryKeyIndices();
				const targetPK = oldKeyValues ?? (coercedValues ? pkIndices.map(i => coercedValues[i]) : undefined);

				if (!targetPK) {
					throw new Error('DELETE requires oldKeyValues or values with primary key');
				}

				const existingOverlayRow = await this.getOverlayRow(overlay, targetPK);

				if (existingOverlayRow) {
					if (existingOverlayRow[tombstoneIndex] === 1) {
						// Already deleted, nothing to do — return ok without row so callers
						// (e.g. dml-executor auto-event path) know no actual row was removed.
						return { status: 'ok' };
					}
					// Convert to tombstone by updating the tombstone flag. The row is sliced
					// from a row the overlay itself already wrote/coerced — mark preCoerced
					// so the overlay doesn't re-run (non-idempotent) JSON coercion on it.
					const tombstoneRow = [...existingOverlayRow.slice(0, tombstoneIndex), 1, null];
					await this.writeOverlay(overlay, {
						operation: 'update',
						values: tombstoneRow,
						oldKeyValues: targetPK,
						onConflict: args.onConflict,
						preCoerced: true,
					});
					// Return the pre-deletion row so dml-executor emits the auto change event.
					const deletedRow = existingOverlayRow.slice(0, tombstoneIndex) as SqlValue[];
					return { status: 'ok', row: deletedRow };
				} else {
					// Insert tombstone to shadow underlying row
					const schema = this.tableSchema;
					if (!schema) throw new Error('No table schema');
					const tombstoneRow = this.makeTombstoneRow(schema, targetPK);

					// targetPK cells come from oldKeyValues (already coerced, read from the
					// source scan) — mark preCoerced so the overlay doesn't re-run (non-idempotent)
					// JSON coercion on them.
					await this.writeOverlay(overlay, {
						operation: 'insert',
						values: tombstoneRow,
						onConflict: args.onConflict,
						preCoerced: true,
					});
					// Return a minimal placeholder row (PK columns only) so dml-executor
					// recognises the delete as successful and emits the auto change event.
					const placeholderRow: SqlValue[] = new Array(schema.columns.length).fill(null);
					pkIndices.forEach((colIdx, i) => {
						placeholderRow[colIdx] = targetPK[i];
					});
					return { status: 'ok', row: placeholderRow };
				}
			}

			default:
				throw new Error(`Unknown operation: ${operation}`);
		}
	}

	/**
	 * Every overlay write this table makes goes through here, so the overlay's key index (see
	 * `ConnectionOverlayState.keyIndex`) learns each key a write adds and is discarded by any
	 * write that could have taken a key out. A failed write discards it too, then returns or
	 * rethrows unchanged.
	 *
	 * @param keepsKey Only for the delete half of {@link restageAsTombstone}, whose key is
	 *   written back before anything reads the overlay.
	 */
	private async writeOverlay(overlay: VirtualTable, args: UpdateArgs, keepsKey = false): Promise<UpdateResult> {
		let result: UpdateResult;
		try {
			result = await overlay.update(args);
		} catch (e) {
			this.invalidateOverlayKeys();
			throw e;
		}
		const state = this.getOverlayState();
		if (state && !(keepsKey && args.operation === 'delete' && isUpdateOk(result))) {
			const pk = this.soleKeyWritten(args, result, state.keyIndex?.keyOf);
			if (pk) recordOverlayKey(state, pk);
			else invalidateOverlayKeyIndex(state);
		}
		return result;
	}

	/**
	 * The primary key of the one row `args` wrote, when the write can only have added that
	 * key: an ok insert or update that echoed its row, evicted no other row, and did not move a
	 * row off another key. Undefined for anything else — a delete, a failure, an eviction (the
	 * overlay's own REPLACE resolution deleting staged rows), an ok with no echoed row (an
	 * IGNORE, or a host overlay module that does not echo what it wrote) — which the caller
	 * treats as "a key may have left the overlay".
	 *
	 * The tombstone column follows the table's columns, so `pkIndices` address the overlay row
	 * unchanged. `keyOf` is absent while the key index is stale, when the moved-key test has
	 * nothing to protect.
	 */
	private soleKeyWritten(args: UpdateArgs, result: UpdateResult, keyOf: PkKeyOf | undefined): SqlValue[] | undefined {
		if (args.operation === 'delete' || !isUpdateOk(result) || !result.row || result.evictedRows?.length) return undefined;
		const row = result.row;
		const pk = this.getPrimaryKeyIndices().map(i => row[i]);
		if (args.operation === 'update' && args.oldKeyValues && keyOf && keyOf(args.oldKeyValues) !== keyOf(pk)) return undefined;
		return pk;
	}

	/**
	 * What a staged row stores for a statement that changed `names`; see `changed-columns.ts`.
	 * The first list an overlay stores creates its column ids.
	 */
	private encodeChangedColumns(names: readonly string[] | undefined): string | null {
		const state = this.getOverlayState();
		const schema = this.tableSchema;
		if (!names || !state || !schema) return null;
		state.columnIds ??= createColumnIds(schema.columns.length);
		return encodeChangedColumns(names, schema, state.columnIds);
	}

	/** The overlay row that marks `pk` as deleted: the key, NULL in every other column. */
	private makeTombstoneRow(schema: TableSchema, pk: readonly SqlValue[]): SqlValue[] {
		const dataRow: SqlValue[] = new Array(schema.columns.length).fill(null);
		this.getPrimaryKeyIndices().forEach((colIdx, i) => { dataRow[colIdx] = pk[i]; });
		return [...dataRow, 1, null];
	}

	/** Discards this connection's overlay key index; the next merged read rebuilds it. */
	private invalidateOverlayKeys(): void {
		const state = this.getOverlayState();
		if (state) invalidateOverlayKeyIndex(state);
	}

	/**
	 * Strips the tombstone column from an overlay update result.
	 */
	private stripTombstoneFromResult(result: UpdateResult, tombstoneIndex: number): UpdateResult {
		if (isUpdateOk(result) && result.row) {
			// `replacedRow` / `evictedRows` from the overlay's memory module also carry
			// the trailing tombstone column (the overlay schema appends it). Slice it off
			// so consumers see rows that match the user-facing schema.
			//
			// `evictedRows` here are evictions the overlay's OWN memory module performed —
			// an intra-statement secondary-UNIQUE REPLACE against a row written earlier in
			// the same statement (it lives in the overlay, not the underlying, so the
			// isolation layer's own `findMergedUniqueConflict` does not see it). They must
			// flow through to the DML executor's eviction pipeline like any other.
			const replacedRow = result.replacedRow
				? (result.replacedRow.slice(0, tombstoneIndex) as Row)
				: undefined;
			const evictedRows = result.evictedRows
				? result.evictedRows.map(r => r.slice(0, tombstoneIndex) as Row)
				: undefined;
			return { status: 'ok', row: result.row.slice(0, tombstoneIndex), replacedRow, evictedRows };
		}
		return result;
	}

	/**
	 * If a REPLACE conflict displaced a row that lives only in the underlying store,
	 * surface it as `replacedRow` on the success result.  The overlay-only path
	 * already carries `replacedRow` (the overlay's memory module emits it natively);
	 * this overrides only when we have a store-side displacement to report.
	 */
	private attachReplacedUnderlying(result: UpdateResult, replacedUnderlyingRow: Row | undefined): UpdateResult {
		if (!replacedUnderlyingRow) return result;
		if (!isUpdateOk(result) || !result.row) return result;
		return { ...result, row: result.row, replacedRow: replacedUnderlyingRow };
	}

	/**
	 * Surface internal REPLACE evictions of **underlying** rows (rows at OTHER PKs the
	 * isolation layer's own merged-view detection displaced via a tombstone) as
	 * `evictedRows`, so the DML executor runs the full delete pipeline for each. The
	 * passed rows come from `findMergedUniqueConflict`, which yields live underlying
	 * rows already in user-facing schema, so the tombstone-column slice is a defensive
	 * no-op. Preserves any `replacedRow` already attached and **merges** with any
	 * `evictedRows` already present (overlay-internal evictions propagated by
	 * {@link stripTombstoneFromResult}) — the two eviction sources are disjoint per
	 * write today (the conflicting row lives in the overlay XOR the underlying) but
	 * merging keeps both correct if that ever changes.
	 */
	private attachEvicted(result: UpdateResult, evicted: Row[], tombstoneIndex: number): UpdateResult {
		if (evicted.length === 0) return result;
		if (!isUpdateOk(result) || !result.row) return result;
		const stripped = evicted.map(r => r.slice(0, tombstoneIndex) as Row);
		const evictedRows = result.evictedRows ? [...result.evictedRows, ...stripped] : stripped;
		return { ...result, evictedRows };
	}

	/**
	 * Gets a row from the overlay by primary key, driving an O(log n) point lookup and
	 * verifying the key of whatever comes back (see {@link probeRowByPk}). The overlay
	 * schema appends the tombstone column AFTER the table's own columns, so the table's
	 * PK column indices address the overlay row unchanged.
	 *
	 * The default overlay is a memory table that serves the seek, so verification is a
	 * no-op there; it is load-bearing when a host supplies a scan-only module as
	 * `IsolationConfig.overlay`.
	 */
	private async getOverlayRow(overlay: VirtualTable, pk: SqlValue[]): Promise<Row | undefined> {
		return probeRowByPk(overlay, this.getPrimaryKeyIndices(), pk, this.getPkEquals());
	}

	/**
	 * Creates a FilterInfo for a full table scan (no constraints).
	 */
	private createFullScanFilterInfo(): FilterInfo {
		return makeFullScanFilterInfo();
	}

	// ==================== Merged-View Conflict Detection ====================

	/**
	 * Returns the compiled predicate for a partial-UNIQUE constraint, or undefined
	 * when the constraint covers the full table. Compilation is memoized per
	 * UniqueConstraintSchema instance so the hot UNIQUE-check path doesn't recompile.
	 */
	private compileFor(uc: UniqueConstraintSchema): CompiledPredicate | undefined {
		if (!uc.predicate) return undefined;
		let compiled = this.predicateCache.get(uc);
		if (!compiled) {
			compiled = compilePredicate(uc.predicate, this.tableSchema!.columns, this.tableSchema!.name);
			this.predicateCache.set(uc, compiled);
		}
		return compiled;
	}

	/** Same-PK UPDATE gate — the engine's shared `uniqueColumnsChanged`, fed the memoized predicates. */
	private uniqueColumnsChanged(oldRow: Row, newRow: Row): boolean {
		return uniqueColumnsChanged(this.tableSchema!.uniqueConstraints, oldRow, newRow, uc => this.compileFor(uc)?.referencedColumns);
	}

	/**
	 * Same-PK UPDATE gate for a row with no overlay entry: true when the merged UNIQUE
	 * check is owed. Such a row is in the merged view with exactly its committed values,
	 * so an update leaving every UNIQUE-relevant column unchanged cannot add a duplicate
	 * the merged view does not already hold — the staged-row arm's gate and the store's
	 * own write path rest on the same argument. Costs one primary-key lookup and saves,
	 * per constraint, an overlay lookup and a committed-side lookup. A missing committed
	 * row owes the check.
	 *
	 * A skipped row still meets the overlay's own UNIQUE enforcement on its way in, and a
	 * row this transaction staged can collide with it — see {@link writeUncheckedCommittedRow}.
	 *
	 * NOTE: accepted consequence — the commit flush writes trusted, so two connections can
	 * each commit one side of a duplicate. An ungated update of an unrelated column of one
	 * of those rows would have reported the duplicate; the gated one does not, exactly as
	 * the backends' own same-key gates behave. The gate does not create the duplicate, it
	 * only stops an update that leaves the constrained columns alone from noticing it.
	 */
	private async committedRowOwesUniqueCheck(pk: SqlValue[], newRow: Row): Promise<boolean> {
		if (!this.tableSchema?.uniqueConstraints?.length) return false;
		const committed = await this.getUnderlyingRow(pk);
		return committed === undefined || this.uniqueColumnsChanged(committed, newRow);
	}

	/**
	 * Stages a same-PK update of a committed-only row whose merged UNIQUE check the gate
	 * skipped. Entering the overlay still runs the overlay's own UNIQUE enforcement against
	 * the rows this transaction staged, and one can collide: this transaction staged a
	 * value, then another connection committed this row with the same value. The overlay
	 * must not resolve that itself — its REPLACE physically deletes the staged row, so a
	 * committed row that row shadowed reappears instead of being deleted, and its ABORT
	 * names the internal overlay table. So the write first runs under ABORT; a UNIQUE
	 * violation sends the row through the full merged check (which reports, ignores or
	 * tombstones under the statement's OR) and the write is retried.
	 */
	private async writeUncheckedCommittedRow(
		overlay: VirtualTable,
		overlayRow: Row,
		newRow: Row,
		pk: SqlValue[],
		tombstoneIndex: number,
		args: UpdateArgs,
		effectiveOR: ConflictResolution | undefined,
		evicted: Row[],
	): Promise<UpdateResult> {
		const insert = (onConflict: ConflictResolution | undefined) =>
			this.writeOverlay(overlay, { operation: 'insert', values: overlayRow, onConflict, preCoerced: args.preCoerced });
		const first = await insert(ConflictResolution.ABORT);
		if (first.status !== 'constraint' || first.constraint !== 'unique') return first;
		const ucResult = await this.checkMergedUniqueConstraints(overlay, newRow, [pk], tombstoneIndex, args.onConflict, evicted);
		return ucResult ?? await insert(effectiveOR);
	}

	/**
	 * "Same logical key?" — compared under each PK column's declared collation, not
	 * BINARY. The underlying store keys rows collation-aware (e.g. a NOCASE text PK), so
	 * a case-only PK rewrite ('apple' → 'APPLE') is the SAME logical key. A binary
	 * comparison here would mis-classify it as a PK relocation, then resolve the "new"
	 * key back to the same physical underlying row and raise a false UNIQUE PK conflict.
	 * A semantic-ordering member compares through its type's `compare` for the same
	 * reason: both backends key 'PT1H' and 'PT60M' as one row.
	 *
	 * This is the same function the PK probes verify their returned rows with — one
	 * definition, so the write path and the probes cannot disagree about key identity.
	 */
	private keysEqual(a: SqlValue[], b: SqlValue[]): boolean {
		return this.getPkEquals()(a, b);
	}

	private async getUnderlyingRow(pk: SqlValue[]): Promise<Row | undefined> {
		return probeRowByPk(this.underlyingTable, this.getPrimaryKeyIndices(), pk, this.getPkEquals());
	}

	/**
	 * Writes a relocated row at `newPK` in the overlay for a PK-changing UPDATE.
	 *
	 * If the overlay already holds a **tombstone** at newPK (a PK that was freed
	 * earlier in this same transaction), overwrite it via `operation: 'update'`
	 * rather than `operation: 'insert'` — the overlay is itself a StoreTable whose
	 * insert path treats a tombstone row at the target key as a live PK conflict
	 * and would throw `_overlay_<table> PK`. Overwriting the tombstone is the
	 * logical reuse of the freed PK. This mirrors the plain-INSERT tombstone
	 * conversion (~the `existingRow[tombstoneIndex] === 1` branch in `update`).
	 *
	 * A **live** overlay row at newPK is already rejected upstream by
	 * {@link checkMergedPKConflict} (which returns its terminating constraint
	 * result) and by the existing-overlay-row PK-conflict branch, so reaching here
	 * with a non-tombstone overlay row should not happen; if it ever does, fall
	 * through to insert and let the overlay enforce the genuine conflict.
	 */
	private async writeRelocatedRow(
		overlay: VirtualTable,
		newPK: SqlValue[],
		overlayRow: SqlValue[],
		tombstoneIndex: number,
		effectiveOR: ConflictResolution | undefined,
		preCoerced: boolean | undefined,
	): Promise<UpdateResult> {
		const existingAtNewPK = await this.getOverlayRow(overlay, newPK);
		if (existingAtNewPK && existingAtNewPK[tombstoneIndex] === 1) {
			return this.writeOverlay(overlay, {
				operation: 'update',
				values: overlayRow,
				oldKeyValues: newPK,
				onConflict: effectiveOR,
				preCoerced,
			});
		}
		return this.writeOverlay(overlay, {
			operation: 'insert',
			values: overlayRow,
			onConflict: effectiveOR,
			preCoerced,
		});
	}

	/**
	 * Replaces the overlay row at `pk` with a deletion marker, so the underlying row at `pk` is
	 * hidden after flush. Delete-then-insert avoids a same-layer upsert that some BTree
	 * implementations may not handle correctly when updating a value inserted in the same
	 * transaction.
	 *
	 * The key never leaves the overlay, so the delete keeps the key index; a failure between
	 * the two writes, where it may have left, discards the index.
	 */
	private async restageAsTombstone(overlay: VirtualTable, pk: SqlValue[], tombstoneIndex: number): Promise<void> {
		try {
			await this.writeOverlay(overlay, { operation: 'delete', values: undefined, oldKeyValues: pk }, true);
			await this.insertTombstoneForPK(overlay, pk, tombstoneIndex);
		} catch (e) {
			this.invalidateOverlayKeys();
			throw e;
		}
	}

	private async insertTombstoneForPK(overlay: VirtualTable, pk: SqlValue[], tombstoneIndex: number): Promise<void> {
		const schema = this.tableSchema;
		if (!schema) throw new Error('No table schema');
		const tombstoneRow = this.makeTombstoneRow(schema, pk);
		const existing = await this.getOverlayRow(overlay, pk);
		// `pk` is already coerced (callers pass targetPK/coercedValues cells) — mark
		// preCoerced so the overlay doesn't re-run (non-idempotent) JSON coercion on it.
		if (existing) {
			await this.writeOverlay(overlay, { operation: 'update', values: tombstoneRow, oldKeyValues: pk, preCoerced: true });
		} else {
			await this.writeOverlay(overlay, { operation: 'insert', values: tombstoneRow, preCoerced: true });
		}
	}

	/**
	 * Checks if newPK conflicts with an underlying row not already shadowed in the overlay.
	 *
	 * Returns a discriminated outcome:
	 * - `{}` — no conflict (or overlay is authoritative); proceed.
	 * - `{ terminating }` — short-circuit with this UpdateResult (IGNORE / constraint).
	 * - `{ replacedUnderlyingRow }` — REPLACE applied against a row that lives only
	 *   in the underlying store. The caller must surface this row as `replacedRow`
	 *   in the final UpdateResult so the DML executor fires ON DELETE cascades for
	 *   the displaced parent. The overlay still inserts normally; at flush time the
	 *   same-PK collision becomes an UPDATE on the underlying.
	 */
	private async checkMergedPKConflict(
		overlay: VirtualTable,
		newPK: SqlValue[],
		tombstoneIndex: number,
		onConflict?: ConflictResolution,
	): Promise<{ terminating?: UpdateResult; replacedUnderlyingRow?: Row }> {
		const overlayRow = await this.getOverlayRow(overlay, newPK);
		if (overlayRow) return {}; // overlay handles it (tombstone = no conflict; real = overlay enforces)

		const underlyingRow = await this.getUnderlyingRow(newPK);
		if (!underlyingRow) return {};

		// Statement OR > per-constraint default > ABORT.
		const effective = resolveEffective(onConflict, resolvePkDefaultConflict(this.tableSchema!));
		if (effective === ConflictResolution.IGNORE) return { terminating: { status: 'ok', row: undefined } };
		if (effective === ConflictResolution.REPLACE) return { replacedUnderlyingRow: underlyingRow };
		return {
			terminating: {
				status: 'constraint',
				constraint: 'unique',
				message: `UNIQUE constraint failed: ${this.tableName} PK.`,
				existingRow: underlyingRow,
				onConflict: effective,
			}
		};
	}

	/**
	 * Finds a row conflicting with `newRow` on `uc.columns` across the MERGED view —
	 * this connection's overlay superimposed on the underlying committed rows —
	 * excluding `selfPks`. For partial UNIQUE, candidates outside the predicate's scope
	 * are skipped.
	 *
	 * The merged view splits cleanly into two disjoint halves, each searched the way it
	 * is cheap to search:
	 *
	 *     merged view  =  (overlay rows)  ∪  (underlying rows with no overlay entry)
	 *
	 * Phase 1 seeks (or scans) the overlay; Phase 2 seeks (or scans) the underlying,
	 * skipping any candidate whose PK the overlay already owns (Phase 1's territory,
	 * whatever the underlying still says). Together they cover the merged view exactly
	 * once with no row visited twice.
	 *
	 * Phase 1 runs first, so when the constraint was ALREADY violated an overlay-side
	 * conflict is reported in preference to an underlying one. Under a satisfied
	 * constraint at most one conflicting row can exist, so this tie-break only changes
	 * WHICH row is named in that pre-violated case.
	 */
	private async findMergedUniqueConflict(
		overlay: VirtualTable,
		uc: UniqueConstraintSchema,
		predicate: CompiledPredicate | undefined,
		newRow: Row,
		selfPks: SqlValue[][],
		tombstoneIndex: number,
	): Promise<{ pk: SqlValue[]; row: Row } | null> {
		// One comparison function per constrained column — the type's `compare` for a
		// semantic-ordering column ('PT1H' conflicts with 'PT60M', matching both
		// backends' typed enforcement), else the enforcement collation (the index's
		// per-column COLLATE for an index-derived UNIQUE, else the declared column
		// collation) through `compareSqlValuesFast`. Resolved once, above both
		// candidate scans; both phases compare identically. The construction is the
		// engine's `uniqueEnforcementComparators`, shared with the store and memory
		// re-validators so the three backends cannot drift.
		const collations = resolveUniqueEnforcementCollations(this.tableSchema!, uc, this.collationResolver);
		const compares = uniqueEnforcementComparators(this.tableSchema!.columns, uc.columns, collations);

		const overlayConflict = await this.findOverlayUniqueConflict(overlay, uc, predicate, newRow, selfPks, tombstoneIndex, compares);
		if (overlayConflict) return overlayConflict;

		return this.findUnderlyingUniqueConflict(overlay, uc, predicate, newRow, selfPks, compares);
	}

	/**
	 * Phase 1 — find a live overlay row (this connection's uncommitted write set)
	 * conflicting with `newRow`. Tombstones and `selfPks` are skipped; a matching live
	 * overlay row IS the merged row (stripped of the trailing tombstone column), and its
	 * overlay value — not any stale underlying value — is what the merged view holds for
	 * that PK (isolation-merged-unique-stale-underlying-false-positive).
	 *
	 * The lookup is an equality seek on the overlay's own copy of `uc`'s index when
	 * {@link overlaySeekIndex} resolves one, else the full scan, so a transaction's write
	 * cost does not grow with the rows it has already staged. The seek is a request the
	 * overlay never negotiated (a host overlay may answer with every row, tombstones
	 * included), so every returned row still gets the per-row checks.
	 */
	private async findOverlayUniqueConflict(
		overlay: VirtualTable,
		uc: UniqueConstraintSchema,
		predicate: CompiledPredicate | undefined,
		newRow: Row,
		selfPks: SqlValue[][],
		tombstoneIndex: number,
		compares: ReadonlyArray<(a: SqlValue, b: SqlValue) => number>,
	): Promise<{ pk: SqlValue[]; row: Row } | null> {
		if (!overlay.query) return null;
		const pkIndices = this.getPrimaryKeyIndices();

		const seekIndex = this.overlaySeekIndex(overlay, uc);
		const filterInfo = seekIndex
			? makeSecondaryIndexEqSeekFilter(seekIndex, indexKeyOf(seekIndex, newRow))
			: this.createFullScanFilterInfo();

		for await (const overlayRow of overlay.query(filterInfo)) {
			if (overlayRow[tombstoneIndex] === 1) continue; // deletion marker — not a live row
			const pk = pkIndices.map(i => overlayRow[i]);
			if (selfPks.some(self => this.keysEqual(pk, self))) continue;

			const mergedRow = overlayRow.slice(0, tombstoneIndex) as Row;
			if (this.rowMatchesUniqueConstraint(mergedRow, newRow, uc.columns, compares, predicate)) {
				return { pk, row: mergedRow };
			}
		}
		return null;
	}

	/**
	 * Phase 2 — find an underlying committed row conflicting with `newRow`, skipping
	 * `selfPks` and any PK the overlay already owns (Phase 1's territory). The lookup is
	 * an index seek when {@link underlyingSeekIndex} allows it, else the full scan —
	 * either way the per-column match runs, so a module that ignores the index hint and
	 * returns extra rows stays correct. `getOverlayRow` fires only for the candidates the
	 * seek actually returned, so it no longer costs one lookup per underlying row.
	 */
	private async findUnderlyingUniqueConflict(
		overlay: VirtualTable,
		uc: UniqueConstraintSchema,
		predicate: CompiledPredicate | undefined,
		newRow: Row,
		selfPks: SqlValue[][],
		compares: ReadonlyArray<(a: SqlValue, b: SqlValue) => number>,
	): Promise<{ pk: SqlValue[]; row: Row } | null> {
		if (!this.underlyingTable.query) return null;
		const pkIndices = this.getPrimaryKeyIndices();

		const seekIndex = this.underlyingSeekIndex(uc);
		const filterInfo = seekIndex
			? makeSecondaryIndexEqSeekFilter(seekIndex, indexKeyOf(seekIndex, newRow))
			: this.createFullScanFilterInfo();

		for await (const underlyingRow of this.underlyingTable.query(filterInfo)) {
			const pk = pkIndices.map(i => underlyingRow[i]);
			if (selfPks.some(self => this.keysEqual(pk, self))) continue;

			// A PK with any overlay entry (live OR tombstone) belongs to Phase 1, which
			// evaluated the overlay's value for it. Skip here whatever the underlying holds.
			const overlayRow = await this.getOverlayRow(overlay, pk);
			if (overlayRow) continue;

			if (this.rowMatchesUniqueConstraint(underlyingRow, newRow, uc.columns, compares, predicate)) {
				return { pk, row: underlyingRow };
			}
		}
		return null;
	}

	/**
	 * True-match test shared by both merged-check phases so they compare identically:
	 * `candidate` matches `newRow` on every constrained column under that column's
	 * comparison function (NULLs never match), and — for a partial UNIQUE — the
	 * predicate holds for `candidate`.
	 *
	 * `compares` carries one function per constrained column, resolved once in
	 * {@link findMergedUniqueConflict}: the type's `compare` for a semantic-ordering
	 * column, else the enforcement collation (the index's per-column COLLATE for an
	 * index-derived UNIQUE, else the declared column collation) — the latter enforces
	 * a UNIQUE over a collated column against merged rows through the isolation path
	 * (unique-constraint-honors-column-collation / store-index-derived-unique).
	 */
	private rowMatchesUniqueConstraint(
		candidate: Row,
		newRow: Row,
		constrainedCols: ReadonlyArray<number>,
		compares: ReadonlyArray<(a: SqlValue, b: SqlValue) => number>,
		predicate: CompiledPredicate | undefined,
	): boolean {
		const matches = constrainedCols.every((idx, i) => {
			if (newRow[idx] === null || candidate[idx] === null) return false;
			return compares[i](newRow[idx], candidate[idx]) === 0;
		});
		if (!matches) return false;
		// Partial UNIQUE: candidate must also be in the predicate's scope to conflict.
		if (predicate && predicate.evaluate(candidate) !== true) return false;
		return true;
	}

	/** The underlying's index Phase 2 may seek for `uc`; see {@link seekableUniqueIndex}. */
	private underlyingSeekIndex(uc: UniqueConstraintSchema): IndexSchema | null {
		return this.seekableUniqueIndex(this.underlyingTable, this.tableSchema?.indexes, uc, uc);
	}

	/**
	 * The overlay's index Phase 1 may seek for `uc`, asked about the overlay's OWN copy of
	 * the rule (see {@link overlayUniqueConstraintFor}); null falls back to the full scan.
	 * Every overlay index and rule is narrowed to live rows (`createOverlaySchema`), so the
	 * resolved index holds exactly the live staged rows inside the rule's scope; `uc`'s own
	 * predicate, re-applied per row, still decides membership.
	 *
	 * Resolved on every call rather than cached: index DDL and ALTER change the overlay's
	 * schema mid-transaction, and the lookup is a few array scans over the rule list.
	 */
	private overlaySeekIndex(overlay: VirtualTable, uc: UniqueConstraintSchema): IndexSchema | null {
		const overlayUc = overlayUniqueConstraintFor(overlay.tableSchema?.uniqueConstraints, uc);
		if (!overlayUc) return null;
		return this.seekableUniqueIndex(overlay, overlay.tableSchema?.indexes, overlayUc, uc);
	}

	/**
	 * The secondary index of `table` an equality seek may use to find `baseUc`'s
	 * candidates, or null to fall back to a full scan. `tableUc` is the rule as `table`
	 * knows it — the same object for the underlying, the overlay's narrowed copy for the
	 * overlay — and `baseUc` the rule as this table enforces it.
	 *
	 * Which index:
	 *  - a constraint synthesized from a `CREATE UNIQUE INDEX` → that index, when
	 *    `derivedFromIndex` still names a live entry in `schemaIndexes`;
	 *  - any other (`u integer unique`, table-level `unique (a, b)`) → whatever `table`'s
	 *    module answers through `getUniqueConstraintIndex`. Its enforcing index is usually
	 *    absent from the engine-facing schema (the store's and memory's hidden `_uc_*`),
	 *    and only the module knows whether it built one or reused a user index, so the
	 *    isolation layer never derives the name itself. A module without the hook gets the
	 *    full scan.
	 *
	 * Either way the index must also cover exactly `baseUc.columns`, and every key
	 * column's index bytes must be keyed under the collation this check ENFORCES under
	 * ({@link enforcementCollationsAreSeekable}).
	 */
	private seekableUniqueIndex(
		table: VirtualTable,
		schemaIndexes: ReadonlyArray<IndexSchema> | undefined,
		tableUc: UniqueConstraintSchema,
		baseUc: UniqueConstraintSchema,
	): IndexSchema | null {
		const index = tableUc.derivedFromIndex
			// DROP INDEX may have retired it before a stale UC object is retired.
			? schemaIndexes?.find(i => i.name === tableUc.derivedFromIndex)
			: table.getUniqueConstraintIndex?.(tableUc);
		if (!index || !indexCoversExactly(index, baseUc.columns)) return null;
		return this.enforcementCollationsAreSeekable(baseUc) ? index : null;
	}

	/**
	 * True when an equality seek on an index enforcing `uc` returns every row equal to the
	 * probe under the collation `uc` is enforced under — the collation half of
	 * {@link seekableUniqueIndex}'s gate.
	 *
	 * This half is what makes the seek sound rather than merely fast:
	 * the seek REPLACES the full scan, so a window narrower than the enforcement-equal set
	 * silently loses a UNIQUE violation. It used to demand BINARY outright, because the
	 * store keyed every index column under the table-wide key collation and ignored the
	 * connection's collation registry. Index bytes now encode under the index column's own
	 * effective collation, which for an index-derived UNIQUE IS the enforcement collation
	 * — so a collated index is seekable, column by column, exactly when
	 * {@link keyHonorsCollation} says the index key holds the enforcement collation's
	 * equality (a collation-blind `json` / temporal column keys hard-`BINARY`, so a probe
	 * for `'B@X'` would byte-miss the committed `'b@x'`).
	 *
	 * Equality is all the seek needs — order preservation is a RANGE concern and no range
	 * is built here (`makeSecondaryIndexEqSeekFilter` emits one EQ per key column and
	 * nothing else), so a custom equality-only collation is fine.
	 */
	private enforcementCollationsAreSeekable(uc: UniqueConstraintSchema): boolean {
		// Enforcement collation per constrained column — the collation the module promised
		// the index honours (for an index-derived UNIQUE it IS the index's COLLATE).
		const enforcement = uniqueEnforcementCollations(this.tableSchema!, uc);
		return uc.columns.every((colIdx, i) =>
			keyHonorsCollation(this.tableSchema!.columns[colIdx]?.logicalType, enforcement[i] ?? 'BINARY'));
	}

	/**
	 * Checks all non-PK UNIQUE constraints against the merged view.
	 * Returns null when all pass or REPLACE evictions succeed.
	 *
	 * A REPLACE eviction tombstones the conflicting live merged row in the overlay
	 * (so the underlying row is deleted at flush) and pushes that row onto `evicted`
	 * — surfaced to the DML executor via `evictedRows` so it runs the full delete
	 * pipeline (change-tracking, FK cascade, auto-events, and the row-time
	 * covering-MV backing maintenance the isolation layer otherwise never drives).
	 */
	private async checkMergedUniqueConstraints(
		overlay: VirtualTable,
		newRow: Row,
		selfPks: SqlValue[][],
		tombstoneIndex: number,
		onConflict: ConflictResolution | undefined,
		evicted: Row[],
	): Promise<UpdateResult | null> {
		const schema = this.tableSchema;
		const uniqueConstraints = schema?.uniqueConstraints;
		if (!uniqueConstraints || uniqueConstraints.length === 0) return null;

		for (const uc of uniqueConstraints) {
			if (uc.columns.some(idx => newRow[idx] === null)) continue;

			// Partial UNIQUE: a row whose predicate is not unambiguously TRUE is
			// outside the index's scope and contributes nothing to uniqueness.
			const predicate = this.compileFor(uc);
			if (predicate && predicate.evaluate(newRow) !== true) continue;

			const conflict = await this.findMergedUniqueConflict(overlay, uc, predicate, newRow, selfPks, tombstoneIndex);
			if (!conflict) continue;

			// Statement OR > per-UC defaultConflict > ABORT.
			const effective = resolveEffective(onConflict, uc.defaultConflict);
			if (effective === ConflictResolution.IGNORE) return { status: 'ok', row: undefined };
			if (effective === ConflictResolution.REPLACE) {
				await this.insertTombstoneForPK(overlay, conflict.pk, tombstoneIndex);
				// Report the eviction. `conflict.row` is the merged row in user-facing
				// schema shape whether it was found overlay-side (Phase 1) or
				// underlying-side (Phase 2). The executor maintains the covering backing.
				evicted.push(conflict.row);
				continue;
			}
			const colNames = uc.columns.map(i => schema!.columns[i].name).join(', ');
			return {
				status: 'constraint',
				constraint: 'unique',
				message: `UNIQUE constraint failed: ${schema!.name} (${colNames})`,
				existingRow: conflict.row,
				onConflict: effective,
			};
		}
		return null;
	}

	// ==================== Transaction Lifecycle ====================

	async begin(): Promise<void> {
		await this.underlyingTable.begin?.();
		await this.overlayTable?.begin?.();
	}

	async sync(): Promise<void> {
		await this.underlyingTable.sync?.();
		await this.overlayTable?.sync?.();
	}

	async commit(): Promise<void> {
		// Route through the module coordinator (see onConnectionCommit) so even the
		// table-level commit path performs the atomic apply-all-then-commit-all flush
		// across the whole db-transaction's overlays, rather than committing this
		// table's underlying in isolation (which tears a multi-table commit).
		await this.isolationModule.commitConnectionOverlays(this.db);
	}

	async rollback(): Promise<void> {
		await this.underlyingTable.rollback?.();
		await this.clearOverlay();
	}

	/**
	 * Discards the connection-scoped overlay entirely. The module frees the overlay's
	 * staging table (see IsolationModule.clearConnectionOverlay → releaseOverlayTable) rather
	 * than merely dropping the reference — the overlay module's registry pins the manager, so
	 * a bare reference-drop leaked it for the life of the Database. A fresh overlay is created
	 * lazily via ensureOverlay() on the next write.
	 */
	private async clearOverlay(): Promise<void> {
		await this.isolationModule.clearConnectionOverlay(this.db, this.schemaName, this.tableName);
	}

	// ==================== Savepoints ====================
	// Overlay savepoints are managed by IsolatedConnection (which forwards
	// to the overlay's own registered connection). The table-level methods
	// only forward to the underlying table to avoid double-savepointing.

	async savepoint(index: number): Promise<void> {
		await this.underlyingTable.savepoint?.(index);
	}

	async release(index: number): Promise<void> {
		await this.underlyingTable.release?.(index);
	}

	async rollbackTo(index: number): Promise<void> {
		await this.underlyingTable.rollbackTo?.(index);
	}

	// ==================== Schema Operations ====================

	/**
	 * Releases only what this wrapper itself opened.
	 *
	 * The overlay is connection-scoped and the writer's underlying handle is memoized and
	 * shared across every `IsolatedTable` for the table, so neither is disconnected here.
	 * A committed-snapshot instance is the exception: `IsolationModule.connectCommitted`
	 * called `underlying.connect(...)` for THIS instance, so this instance releases it —
	 * symmetric by contract, one disconnect per connect.
	 *
	 * Required, not merely tidy: on the memory path `MemoryTable.disconnect` is what removes
	 * the reader's connection from the manager, so without this every committed read leaks a
	 * connection — and the committed layer it pinned — for the life of the table.
	 *
	 * NOTE: symmetry does NOT imply exclusive ownership. An underlying module is free to
	 * re-serve a cached instance from `connect` — `StoreModule` does exactly that, so over
	 * a store the "dedicated" handle IS the writer's `StoreTable` and this call lands on a
	 * shared object. That is safe only because `VirtualTable.disconnect` is contracted
	 * per-statement rather than as a teardown (`StoreTable.disconnect` merely flushes
	 * stats, and the engine already calls it after every scan on the unwrapped store path).
	 * A wrapper author copying this pattern over an underlying with a destructive
	 * `disconnect` would tear down the writer's handle instead.
	 */
	async disconnect(): Promise<void> {
		if (this.readCommitted) {
			await this.underlyingTable.disconnect?.();
		}
	}

	async rename(newName: string): Promise<void> {
		await this.underlyingTable.rename?.(newName);
	}

	async alterSchema(changeInfo: SchemaChangeInfo): Promise<void> {
		// DDL bypasses overlay, goes directly to underlying
		await this.underlyingTable.alterSchema?.(changeInfo);
		// Update our schema reference
		this.tableSchema = this.underlyingTable.tableSchema;
		// Clear any existing overlay - it will be recreated with new schema on next write
		await this.isolationModule.clearConnectionOverlay(this.db, this.schemaName, this.tableName);
	}

	/**
	 * Index DDL delegates to the module rather than driving the underlying and the overlay
	 * directly. The module owns the full protocol — validating against the issuing
	 * connection's effective rows, then adopting the change IN PLACE into every affected
	 * overlay (narrowed to live rows, and with a foreign overlay's rejection poisoning it
	 * rather than losing its staged rows) — and a bare `underlying.createIndex()` +
	 * `overlay.createIndex()` pair silently skips both halves. The engine only ever reaches the
	 * module-level hook, so these instance fields exist for a module that wraps
	 * `IsolationModule` in turn; routing them through the module keeps that path on the same
	 * protocol.
	 *
	 * Declared as optional FIELDS, wired in the constructor only when the module hook exists
	 * (as the statistics pair above is), because an outer wrapper must see the same presence
	 * the engine does — and the module hook itself is present only when the WRAPPED module has
	 * it (see `WRAPPER_HOOK_POLICY`). A plain method would answer "this table can build an
	 * index" for a backend that cannot.
	 */
	readonly createIndex?: (indexInfo: IndexSchema, rows?: IssuerRowSources) => Promise<void>;
	readonly dropIndex?: (indexName: string) => Promise<void>;

	// ==================== Internal Helpers ====================

	/**
	 * Gets the underlying table for direct access (testing/debugging).
	 * @internal
	 */
	getUnderlyingTable(): VirtualTable {
		return this.underlyingTable;
	}

	/**
	 * Gets the overlay table for direct access (testing/debugging).
	 * Returns undefined if overlay hasn't been created yet.
	 * @internal
	 */
	getOverlayTable(): VirtualTable | undefined {
		return this.overlayTable;
	}

	/**
	 * Returns whether there are pending uncommitted changes.
	 */
	hasPendingChanges(): boolean {
		return this.hasChanges;
	}

	/**
	 * Gets the tombstone column name.
	 * @internal
	 */
	getTombstoneColumn(): string {
		return this.tombstoneColumn;
	}

	// ==================== IsolatedTableCallback Implementation ====================

	/**
	 * Called by IsolatedConnection when the database commits.
	 * Flushes overlay to underlying and clears overlay.
	 */
	async onConnectionCommit(): Promise<void> {
		// Delegate to the module coordinator, which flushes EVERY overlay this
		// db-transaction staged (not just this table's) in one apply-all-then-commit-all
		// pass and clears them — so a multi-table commit is atomic. The first connection
		// in the database's commit loop performs the whole flush; later connections find
		// their overlay already cleared and this is a no-op. Poison is enforced inside
		// the coordinator (it aborts before any table commits).
		await this.isolationModule.commitConnectionOverlays(this.db);
		// Clear this table's pre-overlay savepoint set. Kept per-connection (rather than
		// inside the coordinator) so a table that took a savepoint before its first write
		// but never got an overlay still has its set cleared here.
		this.isolationModule.clearPreOverlaySavepoints(this.db, this.schemaName, this.tableName);
	}

	/**
	 * Called by IsolatedConnection when the database rolls back.
	 * Clears overlay without flushing.
	 */
	async onConnectionRollback(): Promise<void> {
		await this.clearOverlay();
		this.isolationModule.clearPreOverlaySavepoints(this.db, this.schemaName, this.tableName);
	}

	/**
	 * Called by IsolatedConnection when a savepoint is created.
	 *
	 * When the overlay exists, its own registered MemoryVirtualTableConnection
	 * receives createSavepoint from the database's connection iteration.
	 * Calling overlayTable.savepoint() here too would double-push onto the
	 * same savepointStack, corrupting the depth-to-index mapping.
	 *
	 * When the overlay does NOT exist (savepoint before first write), we
	 * record the depth so that a later rollbackToSavepoint can clear the
	 * overlay if one was created after the savepoint.
	 */
	async onConnectionSavepoint(index: number): Promise<void> {
		if (!this.overlayTable) {
			this.savepointsBeforeOverlay.add(index);
		}
		// If overlay exists, its registered connection handles it
	}

	/**
	 * Called by IsolatedConnection when a savepoint is released.
	 */
	async onConnectionReleaseSavepoint(index: number): Promise<void> {
		this.savepointsBeforeOverlay.delete(index);
		// If overlay exists, its registered connection handles it
	}

	/**
	 * Called by IsolatedConnection when rolling back to a savepoint.
	 *
	 * If the target savepoint was created before the overlay existed,
	 * the overlay's registered connection has no snapshot to restore —
	 * so we clear the overlay entirely, restoring "no uncommitted changes".
	 */
	async onConnectionRollbackToSavepoint(index: number): Promise<void> {
		// Every overlay of this Database, not just this table's: after a rename the registered
		// connection can belong to the old name (see buildConnection's NOTE), so sweeping by
		// name could miss the live overlay.
		// NOTE: this runs before the overlay's own connection restores its rows. Sound only
		// because no merged read runs inside the Database's rollback broadcast; if one ever
		// could, a rebuild there would store pre-rollback keys (the epoch check does not catch
		// it, since this invalidation came first) — invalidate again after the restore.
		this.isolationModule.invalidateOverlayKeyIndexes(this.db);
		if (this.savepointsBeforeOverlay.has(index)) {
			// Rolling back to before the overlay existed — discard all overlay changes
			await this.clearOverlay();
			// Remove savepoints above the target (they're implicitly gone)
			for (const depth of [...this.savepointsBeforeOverlay]) {
				if (depth > index) {
					this.savepointsBeforeOverlay.delete(depth);
				}
			}
		}
		// If overlay's registered connection has this savepoint, it handles rollback
	}
}

/**
 * The overlay row for a live staged row. `changedColumns` is its stored list, or null when the
 * commit must write every column.
 */
function toOverlayRow(values: Row, changedColumns: string | null): SqlValue[] {
	return [...values, 0, changedColumns];
}

/**
 * `rows` with the first `offset` skipped and at most `limit` (absent: all) emitted after
 * them. Stops pulling `rows` once the limit is met, so the merge beneath stops reading.
 */
async function* applyRowWindow(rows: AsyncIterable<Row>, offset: number, limit: number | undefined): AsyncGenerator<Row> {
	if (limit !== undefined && limit <= 0) return;
	let skipped = 0;
	let emitted = 0;
	for await (const row of rows) {
		if (skipped < offset) {
			skipped++;
			continue;
		}
		yield row;
		if (limit !== undefined && ++emitted >= limit) return;
	}
}

/** True when a comparator result `cmp` (row value vs bound value) satisfies the comparison op. */
function satisfiesBound(cmp: number, op: IndexConstraintOp): boolean {
	switch (op) {
		case IndexConstraintOp.EQ: return cmp === 0;
		case IndexConstraintOp.GT: return cmp > 0;
		case IndexConstraintOp.GE: return cmp >= 0;
		case IndexConstraintOp.LT: return cmp < 0;
		case IndexConstraintOp.LE: return cmp <= 0;
		default: return true;
	}
}

/**
 * True when `index`'s key columns are exactly `columns`, in any order. An index over
 * any other column set cannot answer a UNIQUE probe: the seek would bind the wrong
 * columns and miss committed duplicates.
 */
function indexCoversExactly(index: IndexSchema, columns: ReadonlyArray<number>): boolean {
	return index.columns.length === columns.length
		&& columns.every(col => index.columns.some(c => c.index === col))
		&& index.columns.every(c => columns.includes(c.index));
}

/**
 * The overlay's copy of the base rule `uc` among `overlayRules`, or undefined unless
 * exactly one matches. `createOverlaySchema` copies every rule changing only its
 * predicate, and an ALTER can add rules later, so positions are not reliable: match on
 * `derivedFromIndex` when the rule has one, else on `name`, else on an unnamed rule over
 * the same column list. Undefined sends Phase 1 to the full scan, which is always exact.
 */
function overlayUniqueConstraintFor(
	overlayRules: ReadonlyArray<UniqueConstraintSchema> | undefined,
	uc: UniqueConstraintSchema,
): UniqueConstraintSchema | undefined {
	const isCopy = uc.derivedFromIndex !== undefined
		? (o: UniqueConstraintSchema) => o.derivedFromIndex === uc.derivedFromIndex
		: uc.name !== undefined
			? (o: UniqueConstraintSchema) => o.name === uc.name
			: (o: UniqueConstraintSchema) => o.name === undefined
				&& o.columns.length === uc.columns.length
				&& o.columns.every((col, i) => col === uc.columns[i]);
	const matches = overlayRules?.filter(isCopy) ?? [];
	return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Resolves the per-constraint default conflict action for PK conflicts.
 * Prefers the table-level `PRIMARY KEY (...) ON CONFLICT <action>` clause
 * (the constraint's own declaration) over any column-level `defaultConflict`
 * declared on a PK column (which primarily targets that column's own
 * constraints and only acts as a fallback for PK conflicts).
 *
 * Mirrors the helper of the same name in `quereus/.../layer/manager.ts` — the
 * three-tier rule `statement OR > per-constraint default > ABORT` must agree
 * between the overlay's pre-check and the wrapped vtab's resolver.
 */
function resolvePkDefaultConflict(schema: TableSchema): ConflictResolution | undefined {
	if (schema.primaryKeyDefaultConflict !== undefined) return schema.primaryKeyDefaultConflict;
	for (const def of schema.primaryKeyDefinition) {
		const col = schema.columns[def.index];
		if (col?.defaultConflict !== undefined) return col.defaultConflict;
	}
	return undefined;
}

/**
 * Three-tier conflict-action resolution: statement-level OR > per-constraint
 * default > ABORT.
 */
function resolveEffective(
	stmt: ConflictResolution | undefined,
	perConstraint: ConflictResolution | undefined,
): ConflictResolution {
	return stmt ?? perConstraint ?? ConflictResolution.ABORT;
}
