import { QuereusError } from '../../common/errors.js';
import { StatusCode, type Row } from '../../common/types.js';
import type { Database } from '../../core/database.js';
import { type TableSchema, type IndexSchema, IndexColumnSchema } from '../../schema/table.js';
import { generateTableDDL, generateDropTableDDL } from '../../schema/ddl-generator.js';
import { MemoryTable } from './table.js';
import type { VirtualTableModule, SchemaChangeInfo, IssuerRowSources } from '../module.js';
import { columnNeverNullOnRead } from '../capabilities.js';
import { MemoryTableManager } from './layer/manager.js';
import type { BackingHost, BackingScanRequest, MaintenanceOp, BackingRowChange } from '../backing-host.js';
import { MemoryContentStore, type MemoryContentStoreOptions } from './content-store.js';
import type { VirtualTableConnection } from '../connection.js';
import { MemoryVirtualTableConnection } from './connection.js';
import type { MemoryTableConnection } from './layer/connection.js';
import type { MemoryTableConfig } from './types.js';
import { createMemoryTableLoggers } from './utils/logging.js';
import {
	AccessPlanBuilder,
	constrainedColumns,
	equalityRoleFilterIndex,
	equalitySeekKeyCount,
	equalityServesKeyColumn,
	isMultiValueEquality,
	nullSafeOrderingPrefixLength,
	rangeServesKeyColumn,
	resolveEqualityPrefix,
	validateAccessPlan,
} from '../best-access-plan.js';
import type { BestAccessPlanRequest, BestAccessPlanResult, OrderingSpec, PredicateConstraint } from '../best-access-plan.js';
import type { VTableEventEmitter } from '../events.js';
import { alterEventShape } from '../alter-event-shape.js';
import type { ModuleCapabilities } from '../capabilities.js';
import type { MappingAdvertisement } from '../mapping-advertisement.js';
import type { Schema } from '../../schema/schema.js';
import type { SchemaChangeEvent } from '../../schema/change-events.js';
import { buildAdvertisementsFromTags } from '../../schema/mapping-advertisement-tags.js';
import { PRIMARY_INDEX_NAME, reversedIndexDescriptor } from '../index-descriptor.js';
import { combineConjunctive } from '../../planner/stats/selectivity-combine.js';
import { costedRows } from '../../planner/util/row-estimates.js';
import { normalizeCollationName } from '../../util/comparison.js';
import type { RestorableRowStates } from '../rollback-states.js';
import type { ColumnStatistics, TableStatistics } from '../../planner/stats/catalog-stats.js';

const logger = createMemoryTableLoggers('module');

const EMPTY_COLUMN_SET: ReadonlySet<number> = new Set<number>();

/**
 * Cost per pairwise comparison used to estimate an external sort. Tuned to be
 * commensurate with the access-plan cost units emitted by `AccessPlanBuilder`
 * (e.g. fullscan = rows * 1.0, range scan ≈ rows * 0.5 + 0.3). For 1000 rows
 * a sort costs ≈ 1000 * log2(1000) * 0.1 ≈ 1000 — i.e. comparable to a full
 * scan, which matches the rough heuristic that sorting N rows is on the same
 * order as scanning them once when N is moderate.
 */
const SORT_COST_PER_COMPARISON = 0.1;

/**
 * Per-row cost charged for each unhandled filter when an ordering-only access
 * pattern leaves filters as residual predicates. Mirrors the global
 * FILTER_PER_ROW constant used elsewhere in the cost model.
 */
const RESIDUAL_FILTER_COST_PER_ROW = 0.2;

/**
 * Fraction of the table a single equality seek key is assumed to match when no
 * per-column statistics can answer it.
 *
 * Deliberately the store module's `ARM_SELECTIVITY.eq`
 * (`packages/quereus-store/src/common/store-module-access-plan.ts`) so the two backends
 * price an un-analyzed equality identically. On the un-analyzed 1000-row default it also
 * reproduces the flat 100 rows the physical seek node used to report unconditionally,
 * which is why adopting a real estimate moves almost no plan on an un-analyzed schema.
 */
const EQ_SELECTIVITY_WITHOUT_STATS = 0.1;

/** True when each seek key on this index matches at most one row. */
function isUniqueIndex(index: IndexSchema): boolean {
	// `gatherAvailableIndexes` builds the primary-key pseudo-index without `unique: true`,
	// so the PK is recognised by name rather than by the flag.
	return index.name === PRIMARY_INDEX_NAME || (index.unique ?? false);
}

/**
 * The `ANALYZE`-collected statistics for the table column at `colIdx`, or undefined when
 * the table has none or the column is not covered.
 *
 * `columnStats` is keyed by LOWERCASE COLUMN NAME while this file works in column index,
 * so the lookup goes index → current column name → stats. That direction is what keeps a
 * post-`ANALYZE` `ALTER TABLE` safe: a RENAMED column's current name is absent from the
 * map, and a DROPPED column shifts later indexes onto their own current names — a miss or
 * the right entry, never a neighbour's numbers. Mirrors the store module's `columnStatsFor`.
 */
function columnStatsFor(
	tableInfo: TableSchema,
	stats: TableStatistics,
	colIdx: number,
): ColumnStatistics | undefined {
	const name = tableInfo.columns[colIdx]?.name;
	return name === undefined ? undefined : stats.columnStats.get(name.toLowerCase());
}

/**
 * The fraction of the table ONE equality tuple over `eqCols` is expected to match.
 *
 * Every formula here is the engine's `CatalogStatsProvider.estimateLeaf`: equality is
 * `1 / max(distinctCount, 1)` and the factors combine through the engine's own
 * `combineConjunctive` (damped independence), never a restated product. A seek's
 * advertised row count and the estimate a residual `Filter` above it would carry describe
 * the same row set — two different numbers have the optimizer comparing two different
 * worlds. The store module follows the same rule, so the two backends agree.
 */
function equalityTupleSelectivity(tableInfo: TableSchema, eqCols: readonly number[]): number {
	return measuredEqualitySelectivity(tableInfo, eqCols) ?? EQ_SELECTIVITY_WITHOUT_STATS;
}

/** {@link equalityTupleSelectivity} from statistics alone; undefined when they cannot answer. */
function measuredEqualitySelectivity(tableInfo: TableSchema, eqCols: readonly number[]): number | undefined {
	const stats = tableInfo.statistics;
	// A snapshot taken while the table was EMPTY describes nothing — every `distinctCount`
	// is 0 — and applying it would read `1 / max(0, 1)` as "this equality matches EVERY
	// row". Treated as no statistics at all, as the store module and the engine's own
	// `estimatePredicateSelectivity` both do.
	if (!stats || stats.rowCount <= 0) return undefined;

	const factors: number[] = [];
	for (const colIdx of eqCols) {
		const colStats = columnStatsFor(tableInfo, stats, colIdx);
		// One uncovered equality column falls back WHOLESALE rather than mixing a measured
		// factor with the shape constant — again the store module's rule.
		if (!colStats) return undefined;
		factors.push(1 / Math.max(colStats.distinctCount, 1));
	}
	return factors.length > 0 ? combineConjunctive(factors) : undefined;
}

/**
 * Rows an equality seek is expected to MATCH — which is not the number of seek keys it
 * issues. `inCardinality` counts KEYS (1 for `k = 5`, 3 for `k in (1, 2, 3)`); on a
 * NON-unique index each key matches however many rows share it, so a column with 4
 * distinct values over 2000 rows returns 500 rows for one key.
 *
 * NOTE: this module has no seek-versus-scan veto (the store's `computeBestAccessPlan` has
 * one), so an equality seek matching a large fraction of the table still prices below a
 * full scan — `0.5 + rows * 0.3` against `rows * 1.0`. Harmless while the estimate is the
 * {@link EQ_SELECTIVITY_WITHOUT_STATS} shape constant, and the row count advertised is now
 * honest either way. If a fat seek over an ANALYZEd table ever shows up as a slow plan,
 * the veto is the fix, not a smaller constant.
 *
 * NOTE: `inCardinality` counts the seek keys the module was OFFERED, not the ones the
 * engine will issue — `rule-select-access-path` drops NULL-bearing tuples and collapses
 * duplicates afterwards, so `k in (1, 1, 1)` is priced and estimated as three keys and
 * seeks one. Over-estimating is the safe direction and the cost model has always had the
 * same asymmetry; if a duplicate-heavy or NULL-heavy `IN` ever needs the exact count, the
 * reduction belongs in the module rather than a second copy of it here.
 *
 * NOTE: without per-column statistics the shape constant saturates this estimate at ten
 * seek keys (`10 × 0.1N` is the whole table), which is what makes the ordering comparison
 * in {@link MemoryTableModule.adjustPlanForOrdering} prefer a plain ordered index walk
 * over seek-then-sort from roughly nine keys up. Correct rows either way, and `ANALYZE`
 * resolves it; if a multi-seek with an `ORDER BY` on the seek column shows up as a slow
 * plan on an un-analyzed table, that crossover is where to look.
 */
function estimateEqualityRows(
	tableInfo: TableSchema,
	index: IndexSchema,
	eqCols: readonly number[],
	inCardinality: number,
	estimatedTableSize: number,
): number {
	const perKey = isUniqueIndex(index)
		? 1
		: Math.max(1, Math.floor(estimatedTableSize * equalityTupleSelectivity(tableInfo, eqCols)));
	// A seek cannot return more rows than the table holds.
	//
	// NOTE: the `Math.max(1, …)` floor is now conservative rather than load-bearing. It
	// once guarded the `rows: 0` fold in `rule-select-access-path.selectPhysicalNode`,
	// which folded any fully-handled zero-row access to an `EmptyResultNode`; that fold
	// reads `provablyEmpty` now, so a zero estimate is only an estimate. Kept because
	// dropping it changes what the cost model sees (a 0-row seek prices below every rival
	// and wins plans it should not); revisit if a genuine zero estimate ever needs to
	// reach the cost model.
	return Math.max(1, Math.min(estimatedTableSize, inCardinality * perKey));
}

/**
 * Rows a single-valued equality on a leading part of an index is expected to match.
 *
 * Differs from {@link estimateEqualityRows} in two ways. Uniqueness earns nothing, since a
 * part of a unique key is not unique. And the fallback applies the shape constant once per
 * column, because a flat constant would price every prefix length alike: a plan narrowing
 * on two columns would tie one narrowing on the first, and the tie goes to whichever index
 * was declared first.
 */
function estimateEqualityPrefixRows(
	tableInfo: TableSchema,
	prefixCols: readonly number[],
	estimatedTableSize: number,
): number {
	const selectivity = measuredEqualitySelectivity(tableInfo, prefixCols)
		?? combineConjunctive(prefixCols.map(() => EQ_SELECTIVITY_WITHOUT_STATS));
	return Math.max(1, Math.floor(estimatedTableSize * selectivity));
}

/**
 * A multi-value equality on a leading part of an index (`a in (1, 2)` over `(a, z)`): one seek
 * per prefix key, each walking the group of rows sharing it (see `equalityPrefixKeys` in
 * layer/scan-plan.ts). `rule-select-access-path` builds it as a `plan=5` multi-seek whose width
 * is the prefix's, which tells the scan to treat each key as a prefix.
 *
 * Priced like the single-valued prefix seek, by the rows the walks visit, but never below one
 * seek per key: past the table-size clamp on `rows` (thousands of keys) the per-row price would
 * otherwise fall below a whole-key multi-seek over the same keys, which `eqMatch(inCardinality)`
 * prices per key.
 */
function prefixMultiSeekPlan(
	tableInfo: TableSchema,
	index: IndexSchema,
	seekCols: readonly number[],
	equalityMatches: { readonly inCardinality: number; readonly handledFilters: boolean[] },
	estimatedTableSize: number,
): BestAccessPlanResult {
	const { inCardinality } = equalityMatches;
	const rows = Math.min(estimatedTableSize,
		inCardinality * estimateEqualityPrefixRows(tableInfo, seekCols, estimatedTableSize));
	return AccessPlanBuilder
		.eqMatch(Math.max(rows, inCardinality))
		.setRows(rows)
		.setHandledFilters(equalityMatches.handledFilters)
		.setIsSet(false)
		.setIndexName(index.name)
		.setSeekColumns(seekCols)
		.setExplanation(`Index prefix multi-seek(${inCardinality}) on ${index.name}`)
		.build();
}

/**
 * Estimate the cost of an external O(n log n) sort over `rows` rows. Returns
 * 0 for ≤1 rows where no sort is required.
 */
function estimateSortCost(rows: number): number {
	if (rows <= 1) return 0;
	return rows * Math.log2(rows) * SORT_COST_PER_COMPARISON;
}

/**
 * True when `indexCol`'s equality pick ({@link equalityRoleFilterIndex}, the pick
 * {@link resolveEqualityPrefix} makes) is one this index cannot serve. Such a column fills NO
 * role on the index, range included: `rule-select-access-path` seeks the column's first
 * equality whenever any filter on that column is handled, so a range offered beside it
 * would be built as that equality's seek and then declined.
 */
function blockedByUnservedEquality(indexCol: IndexColumnSchema, filters: readonly PredicateConstraint[]): boolean {
	const i = equalityRoleFilterIndex(filters, indexCol.index);
	return i >= 0 && !equalityServesKeyColumn(filters[i], indexCol);
}

/**
 * Whether handled filter `f` is a multi-valued equality on a column `orderingColumns` names.
 * Such a seek visits its keys one group at a time, so it cannot claim that column's order.
 * Every column of a `TUPLE_IN` counts, not only its `columnIndex`.
 */
function isMultiValueEqualityOnAny(f: PredicateConstraint, orderingColumns: ReadonlySet<number>): boolean {
	return isMultiValueEquality(f) && constrainedColumns(f).some(c => orderingColumns.has(c));
}

/**
 * The columns of `index` bound by an equality predicate (`=` or single-value `IN`) whose
 * collation refines that index column's. These columns are constants for a walk of this
 * index and don't contribute ordering. A coarser equality does not pin: `b = 'x' collate
 * nocase` over a BINARY index admits both the `'X'` and `'x'` groups, and the next key
 * column restarts in each.
 *
 * A runtime-valued `IN` set never qualifies: `isMultiValueEquality` reports it as
 * multi-valued because its member count is unknown at plan time. Nor does a `TUPLE_IN`,
 * which is always multi-valued and whose `columnIndex` is only its first column.
 */
function collectEqualityBoundColumns(filters: readonly PredicateConstraint[], index: IndexSchema): ReadonlySet<number> {
	const cols = new Set<number>();
	for (const indexCol of index.columns) {
		const pinned = filters.some(f =>
			f.columnIndex === indexCol.index
			&& f.usable
			&& equalitySeekKeyCount(f) !== null
			&& !isMultiValueEquality(f)
			&& equalityServesKeyColumn(f, indexCol));
		if (pinned) cols.add(indexCol.index);
	}
	return cols.size === 0 ? EMPTY_COLUMN_SET : cols;
}

/**
 * Whether walking `indexCol` emits the order its table column sorts in. Every consumer of an
 * ordering claim (`ORDER BY`, merge join) works under the column's declared collation, so
 * `(k collate nocase)` over a BINARY `k`, which emits `'a'` before `'B'`, claims nothing on
 * `k`. The store's twin is `indexOrderMatchesDeclaredCollation`.
 */
function indexColumnSortsAsDeclared(tableInfo: TableSchema, indexCol: IndexColumnSchema): boolean {
	const declared = tableInfo.columns[indexCol.index]?.collation;
	return normalizeCollationName(indexCol.collation ?? 'BINARY') === normalizeCollationName(declared ?? 'BINARY');
}

/** Which way a walk of an index runs to deliver a required ordering. */
type OrderingWalk = 'forward' | 'reverse';

/**
 * The plan fields that record a walk's direction: a reversed descriptor for a backwards
 * walk, nothing for a forward one (the engine resolves the forward descriptor itself).
 */
function walkDirectionFields(
	tableInfo: TableSchema,
	indexName: string,
	walk: OrderingWalk,
): Pick<BestAccessPlanResult, 'indexDescriptor'> {
	return walk === 'reverse' ? { indexDescriptor: reversedIndexDescriptor(tableInfo, indexName) } : {};
}

/** The `explains` suffix for an ordering claim served by `indexName`. */
function orderingExplanation(indexName: string, walk: OrderingWalk): string {
	return walk === 'reverse' ? `with ordering from ${indexName} (reverse walk)` : `with ordering from ${indexName}`;
}

/**
 * The number of leading index columns a walk in one direction consumes to deliver
 * `requiredOrdering`, or undefined when that walk cannot deliver it.
 *
 * Leading index columns bound by equality (constant for this scan) are skipped, and so are
 * equality-bound columns interleaved after the matched prefix; they carry no direction.
 * Every other required column must match its index column with direction
 * `indexCol.desc !== reverse`, so all matched columns agree on one walk, and a partial
 * flip (`order by a desc, b asc` over `(a, b)`) matches neither.
 */
function orderingPrefixWalked(
	tableInfo: TableSchema,
	index: IndexSchema,
	requiredOrdering: readonly OrderingSpec[],
	equalityCols: ReadonlySet<number>,
	reverse: boolean,
): number | undefined {
	let i = 0; // pointer into index.columns
	let j = 0; // pointer into requiredOrdering

	while (i < index.columns.length && equalityCols.has(index.columns[i].index)) {
		i++;
	}

	while (j < requiredOrdering.length) {
		if (i >= index.columns.length) return undefined;
		const required = requiredOrdering[j];
		const indexCol = index.columns[i];

		if (required.columnIndex === indexCol.index &&
			required.desc === ((indexCol.desc ?? false) !== reverse) &&
			indexColumnSortsAsDeclared(tableInfo, indexCol)) {
			i++;
			j++;
			continue;
		}

		if (equalityCols.has(indexCol.index)) {
			i++;
			continue;
		}

		return undefined;
	}
	return i;
}

/**
 * The memory module's {@link BackingHost} — the reference implementation of the
 * backing-host capability (see `vtab/backing-host.ts` for the contract). A thin
 * adapter over one {@link MemoryTableManager}, captured **by reference**: a
 * drop+recreate of the same table name builds a fresh manager, so a host (and
 * its `ownsConnection`) is pinned to one backing-table incarnation and never
 * adopts a stale same-name connection from a previous one.
 */
class MemoryBackingHost implements BackingHost {
	constructor(private readonly manager: MemoryTableManager) {}

	ownsConnection(conn: VirtualTableConnection): boolean {
		return conn instanceof MemoryVirtualTableConnection
			&& conn.getMemoryConnection().tableManager === this.manager;
	}

	connect(): VirtualTableConnection {
		const qualifiedName = `${this.manager.schemaName}.${this.manager.tableName}`;
		return new MemoryVirtualTableConnection(qualifiedName, this.manager.connect());
	}

	applyMaintenance(conn: VirtualTableConnection, ops: readonly MaintenanceOp[]): Promise<BackingRowChange[]> {
		return this.manager.applyMaintenanceToLayer(this.unwrap(conn), ops);
	}

	replaceContents(rows: readonly Row[], onDuplicateKey?: () => QuereusError): Promise<void> {
		return this.manager.replaceBaseLayer(rows, onDuplicateKey);
	}

	scanEffective(conn: VirtualTableConnection, req: BackingScanRequest): AsyncIterable<Row> {
		const memConn = this.unwrap(conn);
		// Pending transaction state layered over committed (reads-own-writes),
		// in PK order — the same start-layer choice a `select` from the MV makes.
		return this.manager.scanLayer(memConn.pendingTransactionLayer ?? memConn.readLayer, {
			indexName: 'primary',
			descending: req.descending ?? false,
			equalityPrefix: req.equalityPrefix,
			prefixMatchesNull: true,
		});
	}

	private unwrap(conn: VirtualTableConnection): MemoryTableConnection {
		if (!this.ownsConnection(conn)) {
			throw new QuereusError(
				`connection '${conn.connectionId}' does not belong to backing table `
					+ `'${this.manager.schemaName}.${this.manager.tableName}' (or to this incarnation of it)`,
				StatusCode.INTERNAL,
			);
		}
		return (conn as MemoryVirtualTableConnection).getMemoryConnection();
	}
}

/**
 * A module that provides in-memory table functionality using BTree (inheritree).
 * Tables created with this module persist only for the lifetime of the
 * database connection.
 */
export class MemoryTableModule implements VirtualTableModule<MemoryTable, MemoryTableConfig> {
	/**
	 * Memory tables snapshot the connection's read layer once at `query()` entry
	 * (`startLayer = pendingTransactionLayer ?? readLayer`) and iterate the
	 * captured layer's BTree. Concurrent `query()` calls on a single connection
	 * therefore see consistent, non-mutating snapshots so long as no writer is
	 * in flight — safe for `'reentrant-reads'`.
	 *
	 * Writes are NOT safe to interleave with reads on the same connection:
	 * `ensureTransactionLayer` only allocates a fresh `TransactionLayer` when
	 * `pendingTransactionLayer` is null. Once a transaction is open, subsequent
	 * writes call `recordUpsert` on the SAME `primaryModifications` BTree that
	 * an in-flight `query()` may be iterating, which would tear the iterator's
	 * tree-walk path. `'fully-reentrant'` would require either fresh-per-write
	 * layers or an in-place-mutation-safe iterator; neither is implemented yet.
	 *
	 * If a future change either (a) makes writes always allocate a fresh layer
	 * (autocommit-only path) or (b) audits that mid-iteration BTree mutation
	 * is iterator-safe, this can be upgraded to `'fully-reentrant'`. Likewise,
	 * an in-place layer collapser would force this back to `'serial'`.
	 */
	readonly concurrencyMode = 'reentrant-reads' as const;

	/**
	 * Memory tables snapshot the connection's read layer once at `query()` entry
	 * and iterate the captured layer's immutable BTree (see `concurrencyMode`
	 * above and `layer/connection.ts`). A `DELETE`/`UPDATE` that mutates the table
	 * mid-scan writes a fresh child layer, leaving the in-flight scan's captured
	 * layer untouched — so the scan cursor never observes its own statement's
	 * writes. That is exactly per-scan snapshot isolation, so the DML executor may
	 * STREAM predicate DELETE/UPDATE against memory tables (no eager buffering).
	 * A scan opened after a write does see it; see `runtime/emit/dml-read-phase.ts`.
	 */
	readonly scanSnapshotIsolation = true as const;

	/**
	 * A `_readCommitted` connection on a memory table serves a stable, coherent
	 * committed snapshot for the life of the scan, so it may be read outside the
	 * execution mutex while another connection commits. Audited against four
	 * points — re-verify all four before touching any of them:
	 *
	 * 1. **Commit publishes atomically.** Layers are immutable BTrees and a commit
	 *    hands over by a single assignment to `_currentCommittedLayer`
	 *    (`layer/manager.ts` — `commitTransaction`, `replaceAllRows`, `destroy`,
	 *    `consolidateToBaseLayer`). A reader sees either the pre- or the
	 *    post-commit root, never a mix.
	 * 2. **The read connection is pinned and unregistered.** `_readCommitted`
	 *    creates a fresh manager connection that is never handed to
	 *    `Database.registerConnection` (`table.ts` — `ensureConnection`), so it
	 *    never receives begin/commit/rollback/savepoint broadcasts and never joins
	 *    the writer's transaction. `ensureConnection` is lazy, so its `readLayer`
	 *    pins at the scan's first pull, not at `connect()` — within the obligation,
	 *    which bounds the snapshot at "some commit boundary at or before the read
	 *    began". Every later `query()` on the same instance reuses that connection,
	 *    so two scans of one reader agree.
	 * 3. **`query()` starts from the pinned layer.** `table.ts` reads
	 *    `conn.readLayer` (not `pendingTransactionLayer`) in committed mode, and
	 *    `scanLayerSync` captures the layer's BTree object once at scan start — a
	 *    later whole-tree swap (DDL rebuild, consolidation) leaves the in-flight
	 *    walk on its own tree: stale but coherent, which is the documented
	 *    semantics.
	 * 4. **Nothing detaches or rewrites the pinned layer.** `clearBase()` runs only
	 *    in `TransactionLayer.freeze`, on a pending layer nothing derives from (and
	 *    on trees a DDL rebuild has just created); publishing a head re-points only
	 *    its layer-level parent link (`publishAsHead`), never its trees.
	 *    `MemoryTable.disconnect` releases the connection after the scan.
	 *
	 * Point 3 is the fragile one, and it rests on a property every DDL path in
	 * `layer/base.ts` currently has: each rebuild REPLACES the tree object
	 * (`rebuildPrimaryTreeFromRows`, `rebuildPrimaryTreeStrict`,
	 * `rebuildAllSecondaryIndexes` — and `MemoryIndex.clear()` itself swaps in a
	 * fresh BTree rather than emptying the live one). A rebuild that ever mutated a
	 * published tree in place would empty the very structure a concurrent
	 * index-driven committed read is walking, and the obligation requires an
	 * index-driven plan and a full scan of one snapshot to agree.
	 */
	readonly readCommittedSnapshot = true as const;

	public readonly tables: Map<string, MemoryTableManager> = new Map();
	private eventEmitter?: VTableEventEmitter;

	/**
	 * The `Database`s {@link ensureCatalogSubscription} has already subscribed to, so one
	 * module instance serving two databases subscribes to each one's notifier exactly once.
	 * Weakly held, and no unsubscribe handle is kept: the listener is reachable only from
	 * that Database's own notifier, so it dies with the Database, and closing one clears its
	 * catalog — which destroys every table and empties {@link tables}, after which an event
	 * finds no manager and does nothing.
	 */
	private readonly catalogSubscriptions = new WeakSet<Database>();

	/** Created on the first {@link getContentStore} call, so an instance nobody asks allocates nothing. */
	private contentStore?: MemoryContentStore;

	constructor(
		eventEmitter?: VTableEventEmitter,
		private readonly contentStoreOptions?: MemoryContentStoreOptions,
	) {
		this.eventEmitter = eventEmitter;
	}

	/**
	 * Subscribe (once per `Database`) to the engine's catalog-change notifier, so each of
	 * this module's managers refreshes its own copy of a table whenever the catalog
	 * announces a change to it (see {@link MemoryTableManager.adoptRegisteredSchema} for
	 * what that repairs).
	 *
	 * Called from `create` and `connect` rather than `onRegister`: the Database-constructed
	 * instance is registered through `schemaManager.registerModule('memory', …)`, which never
	 * calls `onRegister`, so those two hooks are the only ones every instance gets. Mirrors
	 * the store module's `ensureSchemaSubscription`.
	 */
	private ensureCatalogSubscription(db: Database): void {
		if (this.catalogSubscriptions.has(db)) return;
		this.catalogSubscriptions.add(db);
		db.schemaManager.getChangeNotifier().addListener(event => this.onCatalogChange(db, event));
	}

	/**
	 * Catalog-change listener: hand the announced table's CURRENT registered record to this
	 * module's manager for it, if any.
	 *
	 * Synchronous, and never throws — `SchemaChangeNotifier.notifyChange` reduces a
	 * listener's throw to a log line, so a failure here would be invisible.
	 *
	 * Four details earn their keep:
	 *
	 * - **The record is read from the catalog by name, not taken from the event payload.**
	 *   `materialized_view_removed` carries only `oldObject`, the table still holding the
	 *   derivation the detach has just removed from the catalog; adopting that payload would
	 *   put the derivation back into the manager's copy and make the next structural ALTER
	 *   re-register the table as a materialized view (whose writes are then silently
	 *   dropped). For the other three events the payload IS the registered object
	 *   (`assertAnnouncedTableIsRegistered` checks it before dispatch), so reading by name
	 *   costs a lookup and changes nothing.
	 * - **The manager comes from this module's own `tables` map, not from
	 *   `record.vtabModule`.** That is what covers an isolation wrapper's underlying memory
	 *   instance without the wrapper forwarding anything: that instance got its own `create`
	 *   call for the same table name and holds its own manager. (The wrapper's per-connection
	 *   OVERLAY tables are invisible here, by two independent reasons: they are created
	 *   through a different module instance under a different name, and they are never
	 *   registered in the catalog.)
	 * - **`manager.db === db`.** Two databases can share one module instance, and the
	 *   `tables` map is keyed by `<schema>.<table>` alone; a manager follows only the
	 *   Database that created it.
	 * - **The two other table-record events are deliberately out of the set.**
	 *   `table_added` announces a record that differs from the manager's own copy only in
	 *   object identity — `finalizeCreatedTableSchema` re-stamps the `vtab*` fields the
	 *   module was already handed. `materialized_view_refreshed` announces no new record at
	 *   all: a refresh mutates the derivation in place on the record it was given, and its
	 *   reshape arm re-registers through this module's own `alterTable` calls and announces
	 *   the result as `table_modified`. (The store module subscribes to `_refreshed` for its
	 *   own reason — it persists the refreshed definition.)
	 */
	private onCatalogChange(db: Database, event: SchemaChangeEvent): void {
		switch (event.type) {
			case 'table_modified':
			case 'materialized_view_added':
			case 'materialized_view_modified':
			case 'materialized_view_removed':
				break;
			default:
				return;
		}
		const manager = this.tables.get(`${event.schemaName}.${event.objectName}`.toLowerCase());
		if (!manager || manager.db !== db) return;
		const record = db.schemaManager.getTable(event.schemaName, event.objectName);
		if (!record) return;
		manager.adoptRegisteredSchema(record);
	}

	/**
	 * Get the event emitter for this module, if one was provided.
	 */
	getEventEmitter(): VTableEventEmitter | undefined {
		return this.eventEmitter;
	}

	/**
	 * Returns capability flags for this module.
	 * Memory module has built-in isolation and savepoint support.
	 */
	getCapabilities(): ModuleCapabilities {
		return {
			isolation: true,
			savepoints: true,
			persistent: false,
			secondaryIndexes: true,
			rangeScans: true,
			// Schema changes here escape the transaction (they survive rollback), but
			// buffered DML still rolls back normally — the SchemaManager catalog is not
			// transaction-scoped. See docs/memory-table.md § "DDL and transactions".
			ddlTransactionality: 'non-transactional',
		};
	}

	/**
	 * Generic-module mapping advertisements: assembled from the `quereus.lens.decomp.*`
	 * reserved tags on this basis schema's tables. Returns `[]` for a schema with no
	 * such tags (the common case), leaving the lens default mapper on its name-match
	 * path. See `docs/lens-default-mapper.md`.
	 */
	getMappingAdvertisements(_db: Database, basisSchema: Schema): readonly MappingAdvertisement[] {
		return buildAdvertisementsFromTags(basisSchema);
	}

	/**
	 * Backing-host capability (see `vtab/backing-host.ts`): resolve the
	 * privileged surface for a table this module owns, or undefined when the
	 * table is unknown to it. The returned host captures the table's CURRENT
	 * {@link MemoryTableManager} by reference, pinning it to this incarnation.
	 */
	getBackingHost(_db: Database, schemaName: string, tableName: string): BackingHost | undefined {
		const manager = this.tables.get(`${schemaName}.${tableName}`.toLowerCase());
		return manager ? new MemoryBackingHost(manager) : undefined;
	}

	/**
	 * Content-store capability (see `vtab/content-store.ts`): the store that keeps this table's
	 * referenced content outside its rows, or undefined when the table is unknown to this module.
	 *
	 * **The same store object for every table the instance holds.** All of an instance's tables
	 * share one heap of content, which is what the contract's "the store belongs to the table"
	 * rule is really about — two tables on two networks have two stores, two tables in one
	 * process do not. Three consequences, all of them wanted: `insert into B select Content from
	 * A` copies no bytes between two tables of the instance; content stays live while a committed
	 * row of ANY of them holds its reference; and a second `MemoryTableModule` is a second,
	 * separate store, which is what keeps an isolation wrapper's private overlay module out of
	 * the picture — its uncommitted rows live in its own instance's tables and can never keep
	 * this instance's content alive.
	 *
	 * Each `Database` constructs its own instance (`core/database.ts`), so by default a store is
	 * per database. A host that registers one instance with two databases gets one store across
	 * both; since {@link tables} is keyed by `<schema>.<table>` alone, those databases already
	 * share table identity, so that introduces nothing new.
	 */
	getContentStore(_db: Database, schemaName: string, tableName: string): MemoryContentStore | undefined {
		if (!this.tables.has(`${schemaName}.${tableName}`.toLowerCase())) return undefined;
		this.contentStore ??= new MemoryContentStore(this.contentStoreOptions, () => this.tables.values());
		return this.contentStore;
	}

	/**
	 * Creates a new memory table definition
	 */
	async create(db: Database, tableSchema: TableSchema): Promise<MemoryTable> {
		this.ensureCatalogSubscription(db);

		// Ensure table doesn't already exist
		const tableKey = `${tableSchema.schemaName}.${tableSchema.name}`.toLowerCase();
		if (this.tables.has(tableKey)) {
			throw new QuereusError(`Memory table '${tableSchema.name}' already exists in schema '${tableSchema.schemaName}'.`, StatusCode.ERROR);
		}

		// Create the MemoryTableManager instance with optional event emitter
		const manager = new MemoryTableManager(
			db,
			tableSchema.vtabModuleName,
			tableSchema.schemaName,
			tableSchema.name,
			tableSchema,
			tableSchema.isReadOnly ?? false,
			this.eventEmitter
		);

		// Register the manager
		this.tables.set(tableKey, manager);
		logger.operation('Create Table', tableSchema.name, {
			schema: tableSchema.schemaName,
			readOnly: tableSchema.isReadOnly ?? false
		});

		// Create the MemoryTable instance
		const table = new MemoryTable(db, this, manager);

		// Emit schema change event after table is fully created. The `ddl` is the
		// statement a sync peer re-executes to replicate the create; without it the
		// migration crosses the wire as an empty statement and does nothing. Rendered
		// lazily — optional chaining short-circuits the whole call (arguments
		// included) when no emitter is wired.
		this.eventEmitter?.emitSchemaChange?.({
			type: 'create',
			objectType: 'table',
			schemaName: tableSchema.schemaName,
			objectName: tableSchema.name,
			ddl: generateTableDDL(tableSchema),
		});

		return table;
	}

	/**
	 * Connects to an existing memory table definition
	 */
	async connect(db: Database, pAux: unknown, moduleName: string, schemaName: string, tableName: string, options: MemoryTableConfig, _tableSchema?: TableSchema): Promise<MemoryTable> {
		this.ensureCatalogSubscription(db);

		const tableKey = `${schemaName}.${tableName}`.toLowerCase();
		const existingManager = this.tables.get(tableKey);

		if (!existingManager) {
			throw new QuereusError(`Memory table definition for '${tableName}' not found. Cannot connect.`, StatusCode.INTERNAL);
		}

		logger.operation('Connect Table', tableName, { schema: schemaName });

		// Create a new MemoryTable instance connected to the existing manager
		return new MemoryTable(db, this, existingManager, options._readCommitted);
	}

	/**
	 * Modern, type-safe access planning interface
	 */
	getBestAccessPlan(
		db: Database,
		tableInfo: TableSchema,
		request: BestAccessPlanRequest
	): BestAccessPlanResult {
		logger.debugLog(`[getBestAccessPlan] Planning access for ${tableInfo.name} with ${request.filters.length} filters`);

		// Get table size estimate for cost calculations. An un-analyzed table
		// arrives as `undefined` ("nobody knows"); fall back to a reasonable
		// default to avoid degenerate costs. A measured 0 is priced as one row
		// (`costedRows`): `fullScan(0)` would cost 0, below every seek. At one row a
		// primary-key seek (0.8) still beats a scan (1.0).
		//
		// NOTE: this constant is now the SOLE fallback for an un-analyzed table. Every
		// planner site that builds a `BestAccessPlanRequest` sends `undefined` rather than
		// substituting 1000 of its own, precisely so a module that can size itself gets the
		// chance. This module COULD take it — `MemoryTableManager.getBaseLayerStats()` is
		// the committed BTree's node count in O(1), reachable from `this.tables` — and
		// deliberately does not yet, because switching every un-analyzed memory table from
		// a flat 1000 to its real size re-prices the default backend under the entire test
		// suite. Tracked as `feat-memory-backend-sizes-itself`; do not "fix" it in passing.
		const estimatedTableSize = costedRows(request.estimatedRows, 1000);

		// Find the best access strategy
		const bestPlan = this.findBestAccessPlan(tableInfo, request, estimatedTableSize);

		// Validate the plan before returning
		validateAccessPlan(request, bestPlan, tableInfo.vtabModuleName);

		logger.debugLog(`[getBestAccessPlan] Selected plan: ${bestPlan.explains} (cost: ${bestPlan.cost}, rows: ${bestPlan.rows})`);

		// The in-memory scan layer threads each index column's declared collation into
		// the range-bound filter and early-termination (scan-plan → plan-filter /
		// scan-layer), so a non-BINARY range/prefix seek visits the collation-correct
		// window. Advertise this so the access-path collation-cover analysis permits a
		// collation-matched non-BINARY range seek instead of declining to a scan.
		return { ...bestPlan, honorsCollatedRangeBounds: true };
	}

	/**
	 * Find the best access plan for the given request
	 */
	private findBestAccessPlan(
		tableInfo: TableSchema,
		request: BestAccessPlanRequest,
		estimatedTableSize: number
	): BestAccessPlanResult {
		// Pre-pass: IS NULL on a never-null column → impossible predicate, empty result.
		// "Never null" is the read-side answer, not the declaration: a declared NOT NULL may
		// be unverified (a column the module marked, a maintained table copying such a
		// column), and stored rows may then hold NULL there.
		for (const filter of request.filters) {
			if (filter.op === 'IS NULL') {
				if (columnNeverNullOnRead(tableInfo, filter.columnIndex)) {
					// A PROOF, not an estimate: no value satisfies `IS NULL` on a never-null
					// column, whatever the table holds now or after this statement writes to
					// it. `empty()` sets cost/rows/`provablyEmpty` together.
					// NOTE: constant folding already rewrites an SQL `col is null` over such a
					// column to false (`planner/analysis/scalar-simplify.ts`), so this arm sees
					// only an IS NULL constraint that reaches the module without passing through
					// that pass; if none ever does, it can go.
					return AccessPlanBuilder
						.empty(new Array(request.filters.length).fill(true))
						.setExplanation('Empty result (IS NULL on never-null column)')
						.build();
				}
			}
		}

		const availableIndexes = this.gatherAvailableIndexes(tableInfo);
		let bestPlan: BestAccessPlanResult | undefined;

		// Try to find an index-based plan
		for (const index of availableIndexes) {
			const indexPlan = this.evaluateIndexAccess(tableInfo, index, request, estimatedTableSize);
			if (!bestPlan || indexPlan.cost < bestPlan.cost) {
				bestPlan = indexPlan;
			}
		}

		// Fallback to full scan if no index plan found
		if (!bestPlan) {
			bestPlan = AccessPlanBuilder
				.fullScan(estimatedTableSize)
				.setHandledFilters(new Array(request.filters.length).fill(false))
				.build();
		}

		// Check if we can satisfy ordering requirements
		if (request.requiredOrdering && request.requiredOrdering.length > 0) {
			bestPlan = this.adjustPlanForOrdering(tableInfo, bestPlan, request, availableIndexes, estimatedTableSize);
		}

		// B-tree scans inherently produce rows in PK order.  Advertise this
		// when there is no explicit ORDER BY so the join rule can pick merge join.
		// When requiredOrdering is present, adjustPlanForOrdering already handled it;
		// adding PK ordering here would incorrectly claim we satisfy a different ORDER BY.
		if (!bestPlan.providesOrdering
			&& !(request.requiredOrdering && request.requiredOrdering.length > 0)
			&& tableInfo.primaryKeyDefinition && tableInfo.primaryKeyDefinition.length > 0
		) {
			const usesSecondaryIndex = bestPlan.indexName && bestPlan.indexName !== PRIMARY_INDEX_NAME;
			if (!usesSecondaryIndex) {
				// This bare advertisement is a claim like any other: a consumer that trusts it
				// (merge join) reads it under the engine's NULLs-FIRST-for-both-directions
				// rule, while the DESC walk emits NULLs LAST. Truncate at the first member a
				// NULL could reach — the store's `buildPkOrderingAdvertisement` gates its twin
				// the same way. Pins are left empty: an equality on a PK member is already
				// visible to the helper as a NULL-excluding entry in `request.filters`.
				const pk = tableInfo.primaryKeyDefinition;
				const claimablePrefix = nullSafeOrderingPrefixLength(
					tableInfo, request, pk, pk.length, EMPTY_COLUMN_SET);
				const pkOrdering: OrderingSpec[] = pk.slice(0, claimablePrefix).map(col => ({
					columnIndex: col.index,
					desc: !!col.desc
				}));
				if (pkOrdering.length > 0) {
					bestPlan = {
						...bestPlan,
						providesOrdering: pkOrdering,
						orderingIndexName: bestPlan.orderingIndexName ?? PRIMARY_INDEX_NAME
					};
				}
			}
		}

		// Prefer plans that fully handle at least one filter over pure full scans when costs tie
		if (request.filters.length > 0 && bestPlan.handledFilters?.some(Boolean) === false) {
			// Small nudge to cost to encourage using any usable index when costs are equal
			bestPlan = { ...bestPlan, cost: bestPlan.cost + 0.01, explains: `${bestPlan.explains} (no filters handled)` };
		}

		// Post-pass: mark tautological IS NOT NULL on never-null columns as handled
		const mergedHandled = [...bestPlan.handledFilters];
		let anyMerged = false;
		for (let i = 0; i < request.filters.length; i++) {
			const filter = request.filters[i];
			if (filter.op === 'IS NOT NULL' && !mergedHandled[i]) {
				if (columnNeverNullOnRead(tableInfo, filter.columnIndex)) {
					mergedHandled[i] = true;
					anyMerged = true;
				}
			}
		}
		if (anyMerged) {
			bestPlan = { ...bestPlan, handledFilters: mergedHandled };
		}

		// Advertise monotonicOn / supportsAsofRight when the chosen path is
		// index-style and walks a sorted index. Downstream optimizer rules use
		// these to license rewrites that depend on total-order emit, not just
		// per-row ordering.
		// TODO: supportsOrdinalSeek is deferred for memory-table — the layered
		// store's scan does not cheaply support O(log N) seek to the kth row.
		const advertisement = this.buildMonotonicAdvertisement(tableInfo, bestPlan, request, availableIndexes);
		if (advertisement.monotonicOn) {
			bestPlan = { ...bestPlan, ...advertisement };
		}

		return bestPlan;
	}

	/**
	 * Compute the monotonic-ordering advertisement for a chosen access plan.
	 * Returns an empty object when the path is non-monotonic (multi-IN multi-seek or a
	 * single-row equality seek) or not advertised as monotonic (OR_RANGE multi-range).
	 *
	 * Also empty when the leading column is walked descending (a DESC key walked forwards,
	 * or an ASC key walked backwards) and a NULL could reach it: a `direction: 'desc'` claim
	 * asserts the same physical order `providesOrdering` would, and such a walk emits NULLs
	 * LAST while the engine's ORDER BY places them FIRST — see
	 * {@link nullSafeOrderingPrefixLength}. `supportsAsofRight` implies `monotonicOn`, so
	 * the two are dropped together.
	 */
	private buildMonotonicAdvertisement(
		tableInfo: TableSchema,
		bestPlan: BestAccessPlanResult,
		request: BestAccessPlanRequest,
		availableIndexes: IndexSchema[],
	): Pick<BestAccessPlanResult, 'monotonicOn' | 'supportsAsofRight'> {
		// Multi-value IN multi-seek visits values in seek-key order (a runtime-valued
		// set included), so it never emits in monotonic order. OR_RANGE is walked as
		// disjoint ranges in index order (`normalizeRanges` in
		// layer/scan-layer.ts), but is still not advertised as monotonic.
		// NOTE: OR_RANGE's emission is index-ordered now, so it could advertise
		// `monotonicOn` here and claim ordering in `adjustPlanForOrdering` /
		// `evaluateOrderingOnlyPlans`. Left off because it changes plans; if a Sort above
		// an OR_RANGE seek ever matters, turn both on together, with plan tests.
		for (let i = 0; i < bestPlan.handledFilters.length; i++) {
			if (!bestPlan.handledFilters[i]) continue;
			const f = request.filters[i];
			if (isMultiValueEquality(f)) return {};
			if (f.op === 'OR_RANGE') return {};
		}

		// Locate the index being walked. Prefer a filter-side index, else the
		// orderingIndexName (set by adjustPlanForOrdering / the PK-ordering post-pass).
		const indexName = bestPlan.indexName ?? bestPlan.orderingIndexName;
		if (!indexName) return {};
		const usedIndex = availableIndexes.find(idx => idx.name === indexName);
		if (!usedIndex || usedIndex.columns.length === 0) return {};

		// Find the leading non-equality-bound column. Equality-bound columns are
		// constants over the scan and don't contribute to monotonic ordering.
		const equalityBound = collectEqualityBoundColumns(request.filters, usedIndex);
		const trailingNonBound = usedIndex.columns.filter(c => !equalityBound.has(c.index));
		if (trailingNonBound.length === 0) return {}; // single-row equality seek

		const leadingCol = trailingNonBound[0];
		if (!indexColumnSortsAsDeclared(tableInfo, leadingCol)) return {};

		// An ordering claim served backwards carries a reversed descriptor naming this index.
		const reverse = bestPlan.indexDescriptor?.reverse === true;

		// A nullable leading column walked descending sends its NULLs to the END; the
		// engine's ORDER BY wants them FIRST. `equalityBound` is the pinned set the helper
		// needs (a pinned column never reached this point anyway — it was filtered out above).
		if (nullSafeOrderingPrefixLength(tableInfo, request, [leadingCol], 1, equalityBound, reverse) === 0) {
			return {};
		}

		// Strict iff the leading non-bound column alone determines uniqueness within
		// the path: a unique index (PK or declared unique) where the leading column
		// is the sole remaining unbound key. (For composite PK with a free leading
		// column, the leading column may have duplicate values across rows.)
		const strict = isUniqueIndex(usedIndex) && trailingNonBound.length === 1;

		// The direction the walk actually emits: the column's declared direction, flipped
		// when the plan walks the index backwards.
		const direction: 'asc' | 'desc' = (leadingCol.desc === true) !== reverse ? 'desc' : 'asc';

		return {
			monotonicOn: { columnIndex: leadingCol.index, direction, strict },
			supportsAsofRight: true,
		};
	}

	/**
	 * Evaluate access via a specific index
	 */
	private evaluateIndexAccess(
		tableInfo: TableSchema,
		index: IndexSchema,
		request: BestAccessPlanRequest,
		estimatedTableSize: number
	): BestAccessPlanResult {
		const indexCols = index.columns;
		if (indexCols.length === 0) {
			return AccessPlanBuilder.fullScan(estimatedTableSize)
				.setHandledFilters(new Array(request.filters.length).fill(false))
				.build();
		}

		// Check for equality constraints on index columns (prefix matching)
		const equalityMatches = this.findEqualityMatches(indexCols, request.filters);
		if (equalityMatches.matchCount === indexCols.length) {
			// Perfect equality match on all index columns - index seek (or multi-seek for IN)
			const seekCols = indexCols.slice(0, equalityMatches.matchCount).map(c => c.index);
			const { inCardinality, isMultiSeek } = equalityMatches;
			// NOTE: no seek-key cap and no per-seek positioning term here (the store has both:
			// MAX_MULTI_SEEK_KEYS and inCount * its backend's `seekPositioning`), so a large multi-seek over a
			// small memory table prices optimistically. Harmless while every seek-key list is a
			// literal the author typed; if runtime-valued IN sets start arriving with large
			// ceilings, add the positioning term so the two modules stay comparable.
			//
			// COST stays keyed to `inCardinality` — the number of seek KEYS, which is what the
			// work scales with — while `rows` reports what the seek MATCHES. `eqMatch` derives
			// both from one argument, so the row count is overridden separately. Deriving the
			// cost from the matched-row count instead was measured and rejected: it raises a
			// pushed single-key equality seek from 1.8 to 31.5, which moves the baseline
			// `rule-key-set-seek` reads (`filterInfo.indexInfoOutput.estimatedCost`) and stops
			// the key-set rewrite firing at all. Pricing a fat seek honestly is a real and
			// separate question.
			return AccessPlanBuilder
				.eqMatch(inCardinality)
				.setRows(estimateEqualityRows(tableInfo, index, seekCols, inCardinality, estimatedTableSize))
				.setHandledFilters(equalityMatches.handledFilters)
				.setIsSet(!isMultiSeek)
				.setIndexName(index.name)
				.setSeekColumns(seekCols)
				.setExplanation(`Index ${isMultiSeek ? `multi-seek(${inCardinality})` : 'seek'} on ${index.name}`)
				.build();
		}

		// Prefix-equality + trailing-range on composite indexes.
		//
		// Only over a single-valued prefix: `rule-select-access-path` seeks a prefix-range with
		// one prefix key, so for `a in (1, 2) and b > 15` it would decline the range this arm
		// advertises to a full scan. A multi-value prefix falls through to the prefix multi-seek
		// below, which leaves the trailing range as a residual (the store's `tryIndexAccessPlan`
		// excludes it for the same reason).
		// NOTE: so each prefix group is walked whole and the range filters it. If a wide group
		// under a selective trailing range ever shows up as slow, teach the multi-seek a
		// per-group range (the rule a cross-product prefix-range seek) rather than claiming it here.
		//
		// The prefix needs only what any equality seek needs (`equalityServesKeyColumn`, via
		// `resolveEqualityPrefix`): the rule judges a prefix-range's prefix equalities as
		// equalities, and re-applies a coarser-safe one above the seek. The trailing bound
		// still needs its own collation match, which `findRangeMatch` tests.
		if (!equalityMatches.isMultiSeek
			&& equalityMatches.matchCount > 0 && equalityMatches.matchCount < indexCols.length) {
			const trailingCol = indexCols[equalityMatches.matchCount];
			const trailingRange = this.findRangeMatch(trailingCol, request.filters);
			if (trailingRange.hasRange) {
				const combinedHandled = equalityMatches.handledFilters.map(
					(eq, i) => eq || trailingRange.handledFilters[i]
				);
				const seekCols = indexCols.slice(0, equalityMatches.matchCount + 1).map(c => c.index);
				const tableFraction = Math.max(1, Math.floor(estimatedTableSize / 8));
				// A range narrows the equality it follows, so this must estimate fewer rows than
				// the equality-only arm below or an index that cannot use the range outranks one
				// that can.
				//
				// NOTE: on an analyzed table with a near-unique prefix this reaches 1 row, which
				// by arithmetic ties a unique whole-key seek at cost 0.8, so declaration order
				// picks between them. If that choice ever shows up as a slow plan, break the tie
				// towards the equality arm.
				const estimatedRows = Math.max(1, Math.min(
					tableFraction,
					Math.floor(estimateEqualityPrefixRows(tableInfo, seekCols.slice(0, -1), estimatedTableSize) / 2),
				));
				return AccessPlanBuilder
					.rangeScan(estimatedRows)
					.setHandledFilters(combinedHandled)
					.setIndexName(index.name)
					.setSeekColumns(seekCols)
					.setExplanation(`Index prefix-range scan on ${index.name}`)
					.build();
			}
		}

		// Equality on leading columns only. A whole-key match already returned above.
		if (equalityMatches.matchCount > 0) {
			const seekCols = indexCols.slice(0, equalityMatches.matchCount).map(c => c.index);
			return equalityMatches.isMultiSeek
				? prefixMultiSeekPlan(tableInfo, index, seekCols, equalityMatches, estimatedTableSize)
				: AccessPlanBuilder
					.eqMatch(estimateEqualityPrefixRows(tableInfo, seekCols, estimatedTableSize))
					.setHandledFilters(equalityMatches.handledFilters)
					.setIsSet(true)
					.setIndexName(index.name)
					.setSeekColumns(seekCols)
					.setExplanation(`Index prefix seek on ${index.name}`)
					.build();
		}

		// Check for range constraints on first index column
		const rangeMatch = this.findRangeMatch(indexCols[0], request.filters);
		if (rangeMatch.hasRange) {
			const estimatedRangeRows = Math.max(1, Math.floor(estimatedTableSize / 4));
			const seekCols = [indexCols[0].index];
			return AccessPlanBuilder
				.rangeScan(estimatedRangeRows)
				.setHandledFilters(rangeMatch.handledFilters)
				.setIndexName(index.name)
				.setSeekColumns(seekCols)
				.setExplanation(`Index range scan on ${index.name}`)
				.build();
		}

		// Check for OR_RANGE constraint on first index column
		const orRangeMatch = this.findOrRangeMatch(indexCols[0], request.filters);
		if (orRangeMatch) {
			const rangeCount = orRangeMatch.rangeCount;
			const estimatedRangeRows = Math.max(1, Math.floor(estimatedTableSize / (4 * rangeCount)) * rangeCount);
			const seekCols = [indexCols[0].index];
			return AccessPlanBuilder
				.rangeScan(estimatedRangeRows)
				.setHandledFilters(orRangeMatch.handledFilters)
				.setIndexName(index.name)
				.setSeekColumns(seekCols)
				.setExplanation(`Index multi-range scan (${rangeCount} ranges) on ${index.name}`)
				.build();
		}

		// No useful index access - return full scan
		return AccessPlanBuilder.fullScan(estimatedTableSize)
			.setHandledFilters(new Array(request.filters.length).fill(false))
			.setExplanation(`Full scan (index ${index.name} not useful)`)
			.build();
	}

	/**
	 * Find equality matches for index columns (prefix matching), through the shared
	 * {@link resolveEqualityPrefix}: `=`, single- and multi-value `IN`, a runtime-valued `IN`
	 * set and a `TUPLE_IN` all fill the equality role, and {@link equalitySeekKeyCount} is the
	 * single well-formedness test. Returns the total cardinality (the product of the seek-key
	 * counts of the distinct picked filters) for cost estimation; for a runtime set that count
	 * is its `maxCount` ceiling, the worst case the engine may deliver, and a `TUPLE_IN` counts
	 * its tuples once however many of its columns it pins.
	 *
	 * Claims the FIRST role-filling filter per column, matching the positional pick
	 * `rule-select-access-path` makes — so a request carrying both a runtime set and a
	 * literal `IN` on one column seeks whichever came first in `filters` order, and the
	 * other survives as a residual. A `TUPLE_IN` picked for only some of its columns is
	 * claimed too: the rule seeks its projection and re-checks it above the scan.
	 *
	 * `isMultiSeek` is NOT `inCardinality > 1`: a runtime set is delivered as a multi-seek
	 * whatever its ceiling, so a `maxCount === 1` set has cardinality 1 yet still walks the
	 * index in seek-key order. {@link isMultiValueEquality} is the authority.
	 *
	 * The prefix stops at a column whose first equality the index cannot serve
	 * ({@link equalityServesKeyColumn}); that filter stays unhandled and becomes a residual.
	 *
	 * NOTE: only the FIRST equality per column is considered, so
	 * `b = 'x' collate nocase and b = 'x'` over a BINARY `b` offers no seek although the
	 * second could seek, and the second still pins `b` for an ordering claim the engine's
	 * `orderingClaimSurvivesCollation` then refuses (it disqualifies an index carrying any
	 * mismatched equality). Claiming the later one would break the positional contract (the
	 * rule seeks the first); revisit only if this shape turns up in real queries.
	 */
	private findEqualityMatches(
		indexCols: ReadonlyArray<IndexColumnSchema>,
		filters: readonly PredicateConstraint[]
	): { matchCount: number; handledFilters: boolean[]; inCardinality: number; isMultiSeek: boolean } {
		const prefix = resolveEqualityPrefix(filters, indexCols);
		const handledFilters = new Array(filters.length).fill(false);
		for (const i of prefix.picks) handledFilters[i] = true;
		return {
			matchCount: prefix.picks.length,
			handledFilters,
			inCardinality: prefix.seekKeyCount,
			isMultiSeek: prefix.isMultiSeek,
		};
	}

	/**
	 * Find range match for a column.
	 *
	 * Claims at most the FIRST lower ('>'/'>=') and the FIRST upper ('<'/'<=') bound,
	 * matching what `rule-select-access-path` actually turns into seek bounds (it picks
	 * per column by position). Claiming a redundant same-side bound as handled would
	 * drop it from the residual filter without ever applying it — `where v > 10 and
	 * v > 30` would wrongly return the `v > 10` rows. Redundant bounds stay unhandled
	 * and survive as a residual `Filter`.
	 *
	 * Offers no range at all when either claimed bound compares under a collation other
	 * than the index column's ({@link rangeServesKeyColumn}), or when the column carries
	 * an equality the index cannot serve ({@link blockedByUnservedEquality}): the rule takes
	 * the first bound of each side on any handled column, so claiming one bound would have
	 * it build the other as well and decline the seek.
	 */
	private findRangeMatch(
		indexCol: IndexColumnSchema,
		filters: readonly PredicateConstraint[]
	): { hasRange: boolean; handledFilters: boolean[] } {
		const handledFilters = new Array(filters.length).fill(false);
		const noRange = { hasRange: false, handledFilters };
		if (blockedByUnservedEquality(indexCol, filters)) return noRange;

		const onColumn = (i: number): boolean => filters[i].columnIndex === indexCol.index && filters[i].usable;
		const lower = filters.findIndex((f, i) => onColumn(i) && (f.op === '>' || f.op === '>='));
		const upper = filters.findIndex((f, i) => onColumn(i) && (f.op === '<' || f.op === '<='));
		const bounds = [lower, upper].filter(i => i >= 0);
		if (bounds.length === 0 || !bounds.every(i => rangeServesKeyColumn(filters[i], indexCol))) return noRange;

		for (const i of bounds) handledFilters[i] = true;
		return { hasRange: true, handledFilters };
	}

	/**
	 * Find OR_RANGE match for a column: the first OR_RANGE on it, when its collation is the
	 * index column's. Declined beside an unserved equality for the reason
	 * {@link findRangeMatch} gives.
	 */
	private findOrRangeMatch(
		indexCol: IndexColumnSchema,
		filters: readonly PredicateConstraint[]
	): { handledFilters: boolean[]; rangeCount: number } | null {
		if (blockedByUnservedEquality(indexCol, filters)) return null;
		const i = filters.findIndex(f => f.columnIndex === indexCol.index && f.usable && f.op === 'OR_RANGE');
		if (i < 0 || !rangeServesKeyColumn(filters[i], indexCol)) return null;
		const handledFilters = new Array(filters.length).fill(false);
		handledFilters[i] = true;
		const rangeCount = filters[i].ranges ? filters[i].ranges!.length : 2;
		return { handledFilters, rangeCount };
	}

	/**
	 * Adjust plan to account for ordering requirements.
	 *
	 * Compares two competing strategies and returns the cheaper:
	 *
	 *   Plan A: keep the chosen filtering plan. If its index also satisfies the
	 *           required ordering (and the access pattern walks it monotonically),
	 *           claim ordering directly. Otherwise charge an estimated external
	 *           sort cost — the plan is returned unchanged and a `SortNode` will
	 *           be inserted above it by the planner.
	 *
	 *   Plan B: scan an alternative index forwards or backwards, applying any
	 *           filters that don't seek into it as residuals. Useful when the
	 *           filter index doesn't cover ordering and the table is small or
	 *           the filter is unselective enough that scan-and-filter beats
	 *           seek-and-sort.
	 *
	 * `validateAccessPlan` enforces that whenever a plan claims `providesOrdering`,
	 * its `indexName` (if any) matches `orderingIndexName` — the cross-index
	 * correctness bug is caught at the boundary regardless of which module
	 * emits the plan.
	 */
	private adjustPlanForOrdering(
		tableInfo: TableSchema,
		plan: BestAccessPlanResult,
		request: BestAccessPlanRequest,
		availableIndexes: IndexSchema[],
		estimatedTableSize: number
	): BestAccessPlanResult {
		// Determine whether plan A's existing access pattern can claim the
		// required ordering. It can iff the chosen filter index satisfies the
		// ordering AND the access pattern walks the index monotonically — i.e.,
		// not OR_RANGE (never claimed; see `buildMonotonicAdvertisement`) and not
		// multi-value IN on an ordering column (visits values in IN-list order).
		const filterIndex = plan.indexName
			? availableIndexes.find(idx => idx.name === plan.indexName)
			: undefined;
		const filterWalk = filterIndex
			? this.indexSatisfiesOrdering(tableInfo, request, filterIndex, request.requiredOrdering!)
			: undefined;

		const orderingColumns = new Set(request.requiredOrdering!.map(o => o.columnIndex));
		const usesOrRange = request.filters.some(
			(f, i) => plan.handledFilters[i] && f.op === 'OR_RANGE'
		);
		const usesMultiInOnOrderedCol = request.filters.some(
			(f, i) => plan.handledFilters[i] && isMultiValueEqualityOnAny(f, orderingColumns)
		);
		let planA: BestAccessPlanResult;
		let planACost: number;
		if (filterWalk !== undefined && !usesOrRange && !usesMultiInOnOrderedCol) {
			// A backwards walk costs what the forward one does: the B-tree steps either way.
			planA = {
				...plan,
				providesOrdering: request.requiredOrdering,
				orderingIndexName: filterIndex!.name,
				...walkDirectionFields(tableInfo, filterIndex!.name, filterWalk),
				explains: `${plan.explains} ${orderingExplanation(filterIndex!.name, filterWalk)}`,
			};
			planACost = plan.cost;
		} else {
			planA = plan;
			planACost = plan.cost + estimateSortCost(plan.rows ?? estimatedTableSize);
		}

		// Plan B: cheapest competing plan that walks an ordering-providing
		// index in either direction (with any unpushable filters becoming
		// residuals). Returns undefined when no such index exists.
		const planB = this.evaluateOrderingOnlyPlans(tableInfo, request, availableIndexes, estimatedTableSize);

		if (planB && planB.cost < planACost) {
			return planB;
		}
		return planA;
	}

	/**
	 * Evaluate alternative access paths that walk an ordering-providing index
	 * directly. Returns the cheapest such plan, or undefined when no index
	 * satisfies the required ordering.
	 *
	 * For each candidate index whose key suffix satisfies `requiredOrdering`,
	 * we first ask `evaluateIndexAccess` whether the index can also push any
	 * filters as a seek/range. If yes (and the resulting access pattern still
	 * walks monotonically), use that plan; otherwise fall back to a pure
	 * ordering scan over the index. Either way we add residual-filter cost
	 * for filters left unhandled.
	 */
	private evaluateOrderingOnlyPlans(
		tableInfo: TableSchema,
		request: BestAccessPlanRequest,
		availableIndexes: IndexSchema[],
		estimatedTableSize: number
	): BestAccessPlanResult | undefined {
		let best: BestAccessPlanResult | undefined;
		const orderingColumns = new Set(request.requiredOrdering!.map(o => o.columnIndex));

		for (const index of availableIndexes) {
			const walk = this.indexSatisfiesOrdering(tableInfo, request, index, request.requiredOrdering!);
			if (walk === undefined) continue;

			// See whether this index can also serve as a filter seek/range.
			const candidate = this.evaluateIndexAccess(tableInfo, index, request, estimatedTableSize);

			// A useful filter pattern that breaks ordering (multi-IN multi-seek — literal
			// or runtime-valued — on an ordering column, or OR_RANGE) cannot claim
			// ordering: a multi-seek visits the index in seek-key order, not column
			// order, so claiming it would elide a Sort the plan needs. Fall back to a
			// pure scan that doesn't push those filters.
			const breaksOrdering = request.filters.some(
				(f, i) => candidate.handledFilters[i]
					&& (f.op === 'OR_RANGE' || isMultiValueEqualityOnAny(f, orderingColumns))
			);

			let basePlan: BestAccessPlanResult;
			if (candidate.indexName === index.name && !breaksOrdering) {
				basePlan = candidate;
			} else {
				// Pure ordering scan over the index — no filters pushed.
				basePlan = AccessPlanBuilder
					.rangeScan(estimatedTableSize)
					.setHandledFilters(new Array(request.filters.length).fill(false))
					.setIndexName(index.name)
					.setExplanation(`Index ordering scan on ${index.name}`)
					.build();
			}

			// Charge per-row residual-filter cost for filters not handled by
			// the chosen access pattern; these remain as a Filter above the leaf.
			const rows = basePlan.rows ?? estimatedTableSize;
			const unhandledCount = basePlan.handledFilters.reduce((n, h) => n + (h ? 0 : 1), 0);
			const residualCost = rows * unhandledCount * RESIDUAL_FILTER_COST_PER_ROW;

			const ordered: BestAccessPlanResult = {
				...basePlan,
				cost: basePlan.cost + residualCost,
				providesOrdering: request.requiredOrdering,
				orderingIndexName: index.name,
				indexName: index.name,
				...walkDirectionFields(tableInfo, index.name, walk),
				explains: `${basePlan.explains} ${orderingExplanation(index.name, walk)}`,
			};

			if (!best || ordered.cost < best.cost) {
				best = ordered;
			}
		}

		return best;
	}

	/**
	 * Which way a walk of `index` delivers `requiredOrdering`: `'forward'` in its declared
	 * key order, `'reverse'` backwards (every matched column flipped), or undefined when
	 * neither does. Forward is tried first. {@link orderingPrefixWalked} does the match,
	 * including the equality-bound columns it skips — those {@link collectEqualityBoundColumns}
	 * finds pinned on THIS index, since whether an equality pins depends on the index
	 * column's collation.
	 *
	 * A match is additionally gated by {@link nullSafeOrderingPrefixLength}, run with the
	 * match's own direction: NULL is this module's lowest key value, so a column walked
	 * descending (DESC walked forwards, ASC walked backwards) emits its NULLs LAST, while
	 * the engine's ORDER BY places them FIRST for both directions (`orderByNullResult`,
	 * util/comparison.ts). The two directions can disagree: a nullable ASC column passes
	 * forwards and fails backwards. The gate is a plain boolean here rather than a
	 * truncation because both callers claim `request.requiredOrdering` VERBATIM, all or
	 * nothing: one unsafe column anywhere in the matched key prefix means that walk
	 * declines. Only the prefix actually consumed by the match is judged — a nullable
	 * column sitting BEYOND it is not part of the claim and must not disqualify the index.
	 * The PK pseudo-index ({@link gatherAvailableIndexes}) flows through here too, so a
	 * primary key is walked backwards, and its nullable members gated, with no
	 * `create index` involved.
	 *
	 * NOTE: `OrderingSpec.nullsFirst` is not compared — nothing in the planner
	 * populates it today, so every required spec leaves it undefined. If NULLS
	 * FIRST/LAST ever reaches requiredOrdering, this must decline the index
	 * unless the placement matches (the store module's
	 * `buildPkOrderingAdvertisement` already does), or the Sort gets elided
	 * against a different NULL placement.
	 */
	private indexSatisfiesOrdering(
		tableInfo: TableSchema,
		request: BestAccessPlanRequest,
		index: IndexSchema,
		requiredOrdering: readonly OrderingSpec[],
	): OrderingWalk | undefined {
		const equalityCols = collectEqualityBoundColumns(request.filters, index);
		const servesWalking = (reverse: boolean): boolean => {
			const consumed = orderingPrefixWalked(tableInfo, index, requiredOrdering, equalityCols, reverse);
			return consumed !== undefined
				&& nullSafeOrderingPrefixLength(tableInfo, request, index.columns, consumed, equalityCols, reverse) === consumed;
		};
		if (servesWalking(false)) return 'forward';
		if (servesWalking(true)) return 'reverse';
		return undefined;
	}

	private gatherAvailableIndexes(tableInfo: TableSchema): IndexSchema[] {
		const availableIndexes: IndexSchema[] = [];

		// Add pseudo-index for primary key
		const pkIndexSchema = {
			name: PRIMARY_INDEX_NAME,
			columns: tableInfo.primaryKeyDefinition
		};
		availableIndexes.push(pkIndexSchema);

		// Add secondary indexes — but exclude partial indexes (those with a WHERE
		// predicate). The planner does not yet check that the query's WHERE
		// implies the partial predicate, so using a partial index for a query
		// it doesn't cover would silently drop matching rows. Treat partial
		// indexes purely as uniqueness enforcers.
		for (const idx of tableInfo.indexes ?? []) {
			if (idx.predicate) continue;
			availableIndexes.push(idx);
		}

		return availableIndexes;
	}

	/**
	 * Destroys a memory table and frees associated resources
	 */
	async destroy(db: Database, pAux: unknown, moduleName: string, schemaName: string, tableName: string): Promise<void> {
		const tableKey = `${schemaName}.${tableName}`.toLowerCase();
		const manager = this.tables.get(tableKey);

		if (manager) {
			// This will call the manager's destroy method which handles cleaning up resources
			await manager.destroy?.();
			this.tables.delete(tableKey);

			// Emit schema change event
			this.eventEmitter?.emitSchemaChange?.({
				type: 'drop',
				objectType: 'table',
				schemaName,
				objectName: tableName,
				ddl: generateDropTableDDL(schemaName, tableName),
			});

			logger.operation('Destroy Table', tableName, { schema: schemaName });
		}
	}

	/**
	 * Renames a memory table's internal registration key.
	 * Called by the ALTER TABLE RENAME TO emitter before the schema catalog update.
	 */
	async renameTable(_db: Database, schemaName: string, oldName: string, newName: string, ddl?: string): Promise<void> {
		const oldKey = `${schemaName}.${oldName}`.toLowerCase();
		const newKey = `${schemaName}.${newName}`.toLowerCase();
		const manager = this.tables.get(oldKey);
		if (manager) {
			manager.renameTable(newName);
			this.tables.delete(oldKey);
			this.tables.set(newKey, manager);
		}

		// Emit-iff-`ddl`, same rule as alterTable below: `ddl` set means this call IS the
		// RENAME TO statement's action; absent means an engine-internal step that must
		// announce nothing. No in-tree caller omits it today — the shadow-table rebuild's
		// trailing rename is itself a RENAME TO statement and is silenced by
		// `withPublicEventsSuppressed`, not by this gate.
		if (ddl !== undefined) {
			this.eventEmitter?.emitSchemaChange?.({
				type: 'alter',
				objectType: 'table',
				schemaName,
				objectName: newName,
				oldObjectName: oldName,
				ddl,
			});
		}
	}

	/**
	 * Alters an existing memory table's structure (ADD/DROP/RENAME COLUMN).
	 */
	async alterTable(db: Database, schemaName: string, tableName: string, change: SchemaChangeInfo, rows?: IssuerRowSources): Promise<TableSchema> {
		const tableKey = `${schemaName}.${tableName}`.toLowerCase();
		const manager = this.tables.get(tableKey);

		if (!manager) {
			throw new QuereusError(`Memory table '${tableName}' not found in schema '${schemaName}'. Cannot alter.`, StatusCode.ERROR);
		}

		// The pre-ALTER schema: the event below names the key an ALTER PRIMARY KEY retires.
		const before = manager.tableSchema;
		switch (change.type) {
			case 'addColumn':
				await manager.addColumn(change.columnDef, change.backfillEvaluator, change.insertAtIndex);
				break;
			case 'dropColumn':
				await manager.dropColumn(change.columnName);
				break;
			case 'renameColumn':
				if (!change.newColumnDefAst) {
					throw new QuereusError('RENAME COLUMN requires a new column definition AST', StatusCode.INTERNAL);
				}
				await manager.renameColumn(change.oldName, change.newColumnDefAst);
				break;
			case 'alterPrimaryKey':
				await manager.alterPrimaryKey(change.newPkColumns, rows);
				break;
			case 'addConstraint':
				await manager.addConstraint(change.constraint, rows, change.restoring);
				break;
			case 'dropConstraint':
				await manager.dropConstraint(change.constraintName);
				break;
			case 'renameConstraint':
				await manager.renameConstraint(change.oldName, change.newName);
				break;
			case 'alterColumn':
				await manager.alterColumn({
					columnName: change.columnName,
					setNotNull: change.setNotNull,
					setDataType: change.setDataType,
					setDefault: change.setDefault,
					setCollation: change.setCollation,
				}, rows);
				break;
		}

		// ONE event per statement, decided here — the single gate for every arm: emit iff
		// the engine marked this call as the statement's own action (`change.ddl` set), and
		// put that text on the event. Engine-internal sub-steps — the inline-constraint
		// installs and revert calls of the engine's ADD COLUMN, the materialized-view
		// backing reshapes, and any wrapper-driven manager call — arrive with no `ddl` and
		// announce nothing. See `SchemaChangeInfo.ddl`; mirrors the store module's gate.
		if (change.ddl !== undefined) {
			this.eventEmitter?.emitSchemaChange?.({
				...alterEventShape(change, before),
				schemaName,
				objectName: tableName,
				ddl: change.ddl,
			});
		}

		// `manager.tableSchema` is the manager's own copy, kept current with the registered
		// record by `ensureCatalogSubscription` — so the statistics, tags, rewritten
		// foreign-key targets and derivation the catalog holds ride along on this answer
		// instead of being overwritten by a copy that fell behind.
		return manager.tableSchema;
	}

	/** `VirtualTableModule.restorableRowStates`: see {@link MemoryTableManager.restorableRowStates}. */
	async restorableRowStates(_db: Database, schemaName: string, tableName: string, _ddl: string): Promise<RestorableRowStates | undefined> {
		return this.tables.get(`${schemaName}.${tableName}`.toLowerCase())?.restorableRowStates();
	}

	/**
	 * Creates an index on a memory table
	 */
	async createIndex(db: Database, schemaName: string, tableName: string, indexSchema: IndexSchema, rows?: IssuerRowSources): Promise<void> {
		const tableKey = `${schemaName}.${tableName}`.toLowerCase();
		const manager = this.tables.get(tableKey);

		if (!manager) {
			throw new QuereusError(`Memory table '${tableName}' not found in schema '${schemaName}'. Cannot create index.`, StatusCode.ERROR);
		}

		// Delegate to the manager to create the index
		await manager.createIndex(indexSchema, undefined, rows);

		logger.operation('Create Index', indexSchema.name, {
			table: tableName,
			schema: schemaName,
			columns: indexSchema.columns.map(col => `${col.index}${col.desc ? ' DESC' : ''}`)
		});
	}

	/**
	 * Drops an index from a memory table
	 */
	async dropIndex(_db: Database, schemaName: string, tableName: string, indexName: string): Promise<void> {
		const tableKey = `${schemaName}.${tableName}`.toLowerCase();
		const manager = this.tables.get(tableKey);

		if (!manager) {
			throw new QuereusError(`Memory table '${tableName}' not found in schema '${schemaName}'. Cannot drop index.`, StatusCode.ERROR);
		}

		await manager.dropIndex(indexName);

		logger.operation('Drop Index', indexName, {
			table: tableName,
			schema: schemaName,
		});
	}
}
