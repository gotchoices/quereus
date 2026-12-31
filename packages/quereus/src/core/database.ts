import { createLogger } from '../common/logger.js';
import { ensureAsyncGeneratorCleanupSupported } from '../util/async-generator-support.js';
import { MisuseError, QuereusError, FailConflictError, RollbackConflictError, TransactionActiveError, throwIfAborted } from '../common/errors.js';
import { StatusCode, type MaybePromise, type SqlParameters, type SqlValue, type Row, type OutputValue, type StatementOptions, type ExecOptions, type OutsideTransactionOptions } from '../common/types.js';
import type { ScalarType } from '../common/datatype.js';
import type { AnyVirtualTableModule } from '../vtab/module.js';
import { Statement } from './statement.js';
import { asOverrun, assertWorkLimit, createWorkBudget, isOverspent, WorkLimitError, type WorkBudget } from '../runtime/work-limit.js';
import { closeFoldedEvaluations } from '../runtime/folded-relation.js';
import { InterruptibleIteration } from './interruptible-iteration.js';
import { combineAbortSignals, type CombinedAbortSignal } from '../util/abort-signal.js';
import { SchemaManager } from '../schema/manager.js';
import type { TableSchema, UniqueConstraintSchema } from '../schema/table.js';
import type { MaintainedTableSchema } from '../schema/derivation.js';
import type { FunctionSchema } from '../schema/function.js';
import { BUILTIN_FUNCTIONS } from '../func/builtins/index.js';
import { createScalarFunction, createAggregateFunction, normalizeFunctionSchema } from '../func/registration.js';
import { FunctionFlags } from '../common/constants.js';
import { MemoryTableModule } from '../vtab/memory/module.js';
import type { VirtualTableConnection } from '../vtab/connection.js';
import { BINARY_COLLATION, NOCASE_COLLATION, RTRIM_COLLATION, normalizeCollationName, type CollationFunction } from '../util/comparison.js';
import { BUILTIN_NORMALIZERS } from '../util/key-serializer.js';
import { Parser } from '../parser/parser.js';
import * as AST from '../parser/ast.js';
import { buildBlock } from '../planner/building/block.js';
import { noEnvelopeCheckScope } from '../planner/building/mutation-context.js';
import { emitPlanNode } from '../runtime/emitters.js';
import { refreshMaintainedTable } from '../runtime/emit/materialized-view.js';
import { withEngineGeneratedColumnGraph } from '../runtime/emit/alter-table.js';
import { Scheduler } from '../runtime/scheduler.js';
import type { RuntimeContext } from '../runtime/types.js';
import { createStrictRowContextMap, wrapTableContextsStrict } from '../runtime/strict-fork.js';
import type { RowDescriptor } from '../planner/nodes/plan-node.js';
import { BlockNode } from '../planner/nodes/block.js';
import type { PlanningContext, RowSourceOverrides } from '../planner/planning-context.js';
import { BuildTimeDependencyTracker } from '../planner/planning-context.js';
import { ParameterScope } from '../planner/scopes/param.js';
import { GlobalScope } from '../planner/scopes/global.js';
import { PlanNode, isRelationalNode } from '../planner/nodes/plan-node.js';
import { TableReferenceNode } from '../planner/nodes/reference.js';
import { PlanNodeType } from '../planner/nodes/plan-node-type.js';
import { getModuleReadCommittedSnapshot } from '../vtab/concurrency.js';
import { registerEmitters } from '../runtime/register.js';
import { serializePlanTree, formatPlanTree } from '../planner/debug.js';
import type { DebugOptions } from '../planner/planning-context.js';
import { EmissionContext } from '../runtime/emission-context.js';
import { Optimizer, DEFAULT_TUNING } from '../planner/optimizer.js';
import type { OptimizerTuning } from '../planner/optimizer-tuning.js';
import { CatalogStatsProvider } from '../planner/stats/catalog-stats.js';
import { databaseRowCountSources, type RowCountSources } from '../planner/stats/table-cardinality.js';
import { registerBuiltinWindowFunctions } from '../func/builtins/builtin-window-functions.js';
import { DatabaseOptionsManager } from './database-options.js';
import { MAINTENANCE_REBUILD_ROW_THRESHOLD } from '../planner/cost/index.js';
import type { InstructionTracer } from '../runtime/types.js';
import { DeclaredSchemaManager } from '../schema/declared-schema-manager.js';
import { DeferredConstraintQueue, type DeferredConstraintOptions } from '../runtime/deferred-constraint-queue.js';
import { type LogicalType, type CollationResolver, type KeyNormalizer, type KeyNormalizerResolver } from '../types/logical-type.js';
import { registerType as registerTypeInRegistry } from '../types/registry.js';
import { emptyBoundParams, getParameterTypes, normalizeBoundParams } from './param.js';
import { rowToObject } from './utils.js';
import { isAsyncIterable, disconnectVTable } from '../runtime/utils.js';
import type { VirtualTable } from '../vtab/table.js';
import { Latches } from '../util/latches.js';
import {
	DatabaseEventEmitter,
	type DatabaseDataChangeEvent,
	type DatabaseSchemaChangeEvent,
	type MaintenanceCollisionEvent,
	type TransactionCommitBatch,
	type BeforeTransactionCommitListener,
	type DataChangeSubscriptionOptions,
	type SchemaChangeSubscriptionOptions,
} from './database-events.js';
import { TransactionManager, type TransactionManagerContext } from './database-transaction.js';
import { InternalStatementCache } from './internal-statement-cache.js';
import { ingestExternalRowChangeBatch, ingestExternalRowWriteBatch } from './database-external-changes.js';
import type { ExternalRowChange, IngestExternalChangesOptions, IngestExternalChangesResult, IngestExternalRowWriteOptions } from './database-internal.js';
import { AssertionEvaluator, type AssertionEvaluatorContext, type AssertionViolation } from './database-assertions.js';
import { WatcherManager, type WatcherManagerContext } from './database-watchers.js';
import { AutoAnalyzeManager, type AutoAnalyzeManagerContext } from './database-auto-analyze.js';
import { CardinalityFeedbackManager } from './database-cardinality-feedback.js';
import type { CardinalityObservations } from '../runtime/cardinality-observations.js';
import { MaterializedViewManager, type BackingConnectionCache, type RegisterMaterializedViewOptions, type ResidualKeyBatch } from './database-materialized-views.js';
import type { BackingRowChange } from '../vtab/backing-host.js';
import type { ChangeScope, Subscription, WatchHandler } from '../planner/analysis/change-scope.js';
import { findPlanWrite } from '../planner/analysis/plan-writes.js';
import { tryGetEventEmitter } from '../vtab/events.js';
import { Table } from './table-handle.js';
import { whenSchemaPersisted } from '../schema/catalog-persistability.js';

const log = createLogger('core:database');
const errorLog = log.extend('error');
const warnLog = log.extend('warn');

/** Result from _buildPlan containing both the plan tree and its schema dependencies. */
export interface BuildPlanResult {
	plan: BlockNode;
	schemaDependencies: BuildTimeDependencyTracker;
}

/**
 * @internal What only the existing-row validation scans plan with — see
 * {@link Statement._noEnvelopeContextTable}, {@link Statement._rowSourceOverrides} and
 * {@link Statement._storedRowsOf}.
 */
export interface ExistingRowScanPlanning {
	readonly noEnvelopeContextTable?: TableSchema;
	readonly rowSourceOverrides?: RowSourceOverrides;
	readonly storedRowsOf?: string;
}

/** The migration of a running `apply schema`; see `Database._setSchemaMigration`. */
export interface SchemaMigration {
	/** Set when the migration failed and its unwind verifiably put the catalog back, before the
	 *  statement's rollback runs. */
	restored: boolean;
}

/** Options accepted by {@link Database.registerCollation}'s third argument. */
export interface RegisterCollationOptions {
	normalizer?: (s: string) => string;
	replicable?: boolean;
	orderPreserving?: boolean;
	version?: string;
}

/** One entry in the per-database collation registry. */
interface CollationEntry {
	comparator: CollationFunction;
	normalizer?: (s: string) => string;
	replicable?: boolean;
	orderPreserving?: boolean;
	version?: string;
}

/** Parse a comma-separated schema path string into an array of trimmed, non-empty names. */
function parseSchemaPath(pathString: string): string[] | undefined {
	if (!pathString) return undefined;
	const parts = pathString.split(',').map(s => s.trim()).filter(s => s.length > 0);
	return parts.length > 0 ? parts : undefined;
}

/**
 * Refuses a batch that spells its own transaction control, for `exec`'s
 * `transaction: true` mode. A `COMMIT` mid-batch would end the batch's
 * transaction, leave the remaining statements running in autocommit, and make
 * the closing commit a silent no-op - atomicity lost with no error raised.
 * `SAVEPOINT` / `RELEASE` / `ROLLBACK TO <savepoint>` nest inside the batch's
 * transaction and cannot end it, so they stay allowed.
 */
function assertNoTransactionControl(batch: readonly AST.Statement[]): void {
	for (const statement of batch) {
		const keyword = transactionControlKeyword(statement);
		if (keyword) {
			throw new MisuseError(`exec with { transaction: true } cannot contain ${keyword}: the option already runs the whole batch as one transaction`);
		}
	}
}

/** The transaction-ending keyword a statement spells, or undefined if it spells none. */
function transactionControlKeyword(statement: AST.Statement): string | undefined {
	switch (statement.type) {
		case 'begin': return 'BEGIN';
		case 'commit': return 'COMMIT';
		case 'rollback': return statement.savepoint === undefined ? 'ROLLBACK' : undefined;
		default: return undefined;
	}
}

/**
 * Represents a connection to an Quereus database (in-memory in this port).
 * Manages schema, prepared statements, virtual tables, and functions.
 */
export class Database implements TransactionManagerContext, AssertionEvaluatorContext, WatcherManagerContext, AutoAnalyzeManagerContext {
	public readonly schemaManager: SchemaManager;
	public readonly declaredSchemaManager: DeclaredSchemaManager;
	private isOpen = true;
	private statements = new Set<Statement>();
	private activeConnections = new Map<string, VirtualTableConnection>();
	public readonly optimizer: Optimizer;
	public readonly options: DatabaseOptionsManager;
	private instructionTracer: InstructionTracer | undefined;
	/** Deferred constraint evaluation queue */
	private readonly deferredConstraints = new DeferredConstraintQueue(this);
	/**
	 * Mutex for serializing statement execution.
	 * This prevents concurrent statements from interfering with each other's
	 * transaction state, matching SQLite's behavior of serializing writes.
	 *
	 * Not quite unconditional: a read-only statement executed with
	 * `readConcurrency: 'committed'` (see {@link StatementOptions}) that passes
	 * {@link _isConcurrentReadEligible} runs WITHOUT this mutex against each
	 * table's last committed state, so it completes even while another statement
	 * is blocked in its virtual-table commit. Everything else — every write, every
	 * default read — still serializes here.
	 */
	private execMutex: Promise<void> = Promise.resolve();
	/**
	 * Depth of currently-held exec-mutex acquisitions. >0 while a statement
	 * (`exec`/`eval`), an external-change ingest, or an MV-refresh sweep holds the
	 * mutex. Read via {@link _isExecuting} so a re-entrant caller (e.g. a module
	 * `notifyLensDeployment` listener that would itself re-enter the engine) can
	 * detect it must defer rather than deadlock on the held mutex.
	 */
	private execMutexDepth = 0;
	/** Set by every schema-change event; the statement that finds it set waits until the modules
	 *  have saved the change (see {@link whenSchemaChangesSaved}). */
	private schemaChangedSinceSave = false;
	/**
	 * Promises of the asynchronous watch handlers fired during the current mutex hold;
	 * null when no hold is active. One list per hold, because a list shared across holds
	 * would make a handler's own write wait on the handler that is waiting for that write.
	 */
	private watchHandlersOfHold: Promise<void>[] | null = null;
	/**
	 * Serialized statement iterations that hold the execution mutex. {@link close} interrupts
	 * each, so an iterator nobody pulls again cannot hold close up, and then waits for the
	 * mutex they release once unwound.
	 */
	private readonly serializedIterations = new Set<InterruptibleIteration<unknown>>();
	/**
	 * Mutex-free committed reads, from their first pull until they have unwound. They hold
	 * no mutex for {@link close} to wait on, so it interrupts each and awaits that instead.
	 */
	private readonly committedReads = new Set<InterruptibleIteration<Row>>();
	/** Aborted by {@link close}. Every statement's runtime signal includes it (see {@link _statementSignal}). */
	private readonly closeController = new AbortController();
	/** The first {@link close} call's promise, which later calls return. */
	private closing: Promise<void> | undefined;
	/** Database-level event emitter for unified reactivity */
	private readonly eventEmitter = new DatabaseEventEmitter();
	/** Transaction management */
	private readonly transactionManager: TransactionManager;
	/** Assertion evaluation */
	private readonly assertionEvaluator: AssertionEvaluator;
	/** Post-commit watcher dispatch */
	private readonly watcherManager: WatcherManager;
	/** Materialized-view schema-change staleness tracking */
	private readonly materializedViewManager: MaterializedViewManager;
	/** Committed-mutation drift tracking that decides when statistics are stale */
	private readonly autoAnalyzeManager: AutoAnalyzeManager;
	/** Observed row-count overlay — exact table sizes seen during execution */
	private readonly cardinalityFeedbackManager: CardinalityFeedbackManager;
	private readonly rowCountSources: RowCountSources;
	/** Per-database collation registry — comparator + optional key normalizer +
	 *  optional REPLICABLE and ORDER-PRESERVING assertions. The normalizer is required
	 *  for index participation; comparator-only collations may still be used in ORDER BY
	 *  but cannot back a compound index. `replicable` (stamped `true` on the built-ins,
	 *  opt-in for a custom collation) is consulted only by the materialized-view
	 *  replicable-collation gate when the backing host demands it
	 *  (see {@link _isCollationReplicable}). `orderPreserving` (same shape) is consulted
	 *  by persistent stores before seeking a byte range or advertising byte order as
	 *  collation order (see {@link _isCollationOrderPreserving}). */
	private readonly collations = new Map<string, CollationEntry>();
	/** Lazily-bound {@link getCollationResolver} closure — created once so callers can
	 *  compare resolver identity, while still reading the live `collations` map. */
	private collationResolver?: CollationResolver;
	/** Lazily-bound {@link getKeyNormalizerResolver} closure — same identity/liveness
	 *  contract as {@link collationResolver}. */
	private keyNormalizerResolver?: KeyNormalizerResolver;
	/** Identities of the schemas registered by {@link registerBuiltinFunctions}, so a
	 *  caller can ask whether a resolved schema IS the built-in rather than merely
	 *  sharing its name. See {@link _isBuiltinFunction}. */
	private readonly builtinFunctionSchemas = new Set<FunctionSchema>();
	/** The entries {@link registerDefaultCollations} installed, so a caller can tell the
	 *  built-in from an application collation registered over a built-in name (`NOCASE`
	 *  and `RTRIM` may be replaced). See {@link _isBuiltinCollation}. */
	private readonly builtinCollationEntries = new Set<CollationEntry>();
	/**
	 * Per-database latch registry — serializes commit / collapse / consolidate /
	 * destroy / schema-change work by string key *within this database*. Scoped to
	 * the `Database` instance (not process-global) so two databases never contend
	 * on the same key. Memory-table managers reach it via `this.db.latches`.
	 */
	public readonly latches = new Latches();
	/**
	 * @internal Per-connection LRU pool of compiled internal statements for the FK
	 * and DDL enforcement paths (RESTRICT probes, cascade DML, drop-referencing
	 * check). Those sites otherwise re-`prepare` a tiny fixed-shape query per
	 * affected row, paying a full parse + plan + emit each time (the engine has no
	 * plan cache). Not a public statement-cache feature — see
	 * {@link InternalStatementCache}. Drained by {@link close}.
	 */
	public readonly _internalStatementCache: InternalStatementCache;

	constructor() {
		this.schemaManager = new SchemaManager(this);
		this.declaredSchemaManager = new DeclaredSchemaManager();
		this.options = new DatabaseOptionsManager();
		this._internalStatementCache = new InternalStatementCache(this);
		log("Database instance created.");

		// Register built-in functions
		this.registerBuiltinFunctions();

		this.schemaManager.getChangeNotifier().addListener(() => { this.schemaChangedSinceSave = true; });

		this.schemaManager.registerModule('memory', new MemoryTableModule());

		// Register built-in collations
		this.registerDefaultCollations();

		// Register built-in window functions
		registerBuiltinWindowFunctions();

		registerEmitters();

		// The row-count sources are constructed before the optimizer so the stats provider
		// and `TableReferenceNode` (via `SchemaManager.getRowCountSources`) read one object.
		this.cardinalityFeedbackManager = new CardinalityFeedbackManager({
			schemaManager: this.schemaManager,
			getTuning: () => this.optimizer.tuning,
			getAutocommit: () => this.transactionManager.getAutocommit(),
			reportedRows: table => this.rowCountSources.reportedRows(table),
			onShift: key => this.noteCardinalityShift(key),
		});
		this.rowCountSources = databaseRowCountSources(this, this.cardinalityFeedbackManager);
		this.optimizer = new Optimizer(DEFAULT_TUNING, new CatalogStatsProvider(undefined, this.rowCountSources));

		// Initialize transaction manager and assertion evaluator
		this.transactionManager = new TransactionManager(this);
		this.assertionEvaluator = new AssertionEvaluator(this);
		this.watcherManager = new WatcherManager(this);
		this.materializedViewManager = new MaterializedViewManager(this);

		// Set up option change listeners
		this.setupOptionListeners();

		// Auto-analyze reads its thresholds from the options above, so it is
		// constructed after they are registered.
		this.autoAnalyzeManager = new AutoAnalyzeManager(this);
	}

	// ============================================================================
	// TransactionManagerContext Implementation
	// ============================================================================

	/** @internal */
	getEventEmitter(): DatabaseEventEmitter {
		return this.eventEmitter;
	}

	/** @internal */
	getDeferredConstraints(): DeferredConstraintQueue {
		return this.deferredConstraints;
	}

	/** @internal See `TransactionManagerContext.findTableByKey`. */
	findTableByKey(tableKey: string): TableSchema | undefined {
		// Tried against each schema rather than split at the dot, which either name may contain.
		for (const schema of this.schemaManager._getAllSchemas()) {
			const prefix = `${schema.name.toLowerCase()}.`;
			if (!tableKey.startsWith(prefix)) continue;
			const table = schema.getTable(tableKey.slice(prefix.length));
			if (table) return table;
		}
		return undefined;
	}

	/** @internal See `TransactionManagerContext.orderBackingConnectionsForCommit`. */
	orderBackingConnectionsForCommit(connections: readonly VirtualTableConnection[]): VirtualTableConnection[] {
		return this.materializedViewManager.orderBackingConnectionsForCommit(connections);
	}

	// ============================================================================
	// AssertionEvaluatorContext Implementation
	// ============================================================================

	/** Get the set of changed base tables */
	getChangedBaseTables(): Set<string> {
		return this.transactionManager.getChangedBaseTables();
	}

	/** @internal Whether the open transaction wrote the table now named `schemaName.tableName`,
	 *  counting a table whose writes all cancelled out and writes made before the transaction
	 *  renamed it. A new table that took a renamed table's old name also answers true for the
	 *  writes logged under that name, so callers must treat true as "may have been written". */
	_transactionWroteTable(schemaName: string, tableName: string): boolean {
		return this.transactionManager.changeLogKeysOf(`${schemaName}.${tableName}`.toLowerCase())
			.some(key => this.transactionManager.hasChangeLogEntry(key));
	}

	/** Get changed PK tuples for a specific base table */
	getChangedKeyTuples(base: string): SqlValue[][] {
		return this.transactionManager.getChangedKeyTuples(base);
	}

	/**
	 * Get changed value tuples projected onto `columnIndices` for a specific
	 * base table. The columns must have been registered for capture via
	 * `registerCaptureSpec` (PK columns are always captured implicitly).
	 */
	getChangedTuples(base: string, columnIndices: readonly number[], pkIndices: readonly number[]): SqlValue[][] {
		return this.transactionManager.getChangedTuples(base, columnIndices, pkIndices);
	}

	/**
	 * Register projection capture demand for a base table. Returns a dispose
	 * handle that removes the spec when called.
	 */
	registerCaptureSpec(baseTable: string, spec: { extraColumns: ReadonlySet<number> }): () => void {
		return this.transactionManager.registerCaptureSpec(baseTable, spec);
	}

	/** @internal Set up listeners for option changes */
	private setupOptionListeners(): void {
		// Register core database options with their change handlers
		this.options.registerOption('runtime_stats', {
			type: 'boolean',
			defaultValue: false,
			aliases: ['runtime_metrics'],
			description: 'Enable runtime execution statistics collection'
			// No onChange needed - consumed directly when creating RuntimeContext
		});

		this.options.registerOption('validate_plan', {
			type: 'boolean',
			defaultValue: false,
			aliases: ['plan_validation'],
			description: 'Enable plan validation before execution',
			onChange: (event) => {
				const newTuning = {
					...this.optimizer.tuning,
					debug: {
						...this.optimizer.tuning.debug,
						validatePlan: event.newValue as boolean
					}
				};
				this.updateOptimizerTuning(newTuning as OptimizerTuning);
				log('Optimizer tuning updated with validate_plan = %s', event.newValue);
			}
		});

		this.options.registerOption('default_vtab_module', {
			type: 'string',
			defaultValue: 'memory',
			description: 'Default virtual table module name',
			onChange: (event) => {
				this.schemaManager.setDefaultVTabModuleName(event.newValue as string);
			}
		});

		this.options.registerOption('default_vtab_args', {
			type: 'object',
			defaultValue: {},
			description: 'Default virtual table module arguments',
			onChange: (event) => {
				this.schemaManager.setDefaultVTabArgs(event.newValue as Record<string, SqlValue>);
			}
		});

		this.options.registerOption('default_column_nullability', {
			type: 'string',
			defaultValue: 'not_null',
			aliases: ['column_nullability_default', 'nullable_default'],
			description: 'Default nullability for columns: "nullable" (SQL standard) or "not_null" (Third Manifesto)',
			onChange: (event) => {
				const value = event.newValue as string;
				if (value !== 'nullable' && value !== 'not_null') {
					throw new QuereusError(`Invalid default_column_nullability value: ${value}. Must be "nullable" or "not_null"`, StatusCode.ERROR);
				}
				log('Default column nullability changed to: %s', value);
			}
		});

		this.options.registerOption('ddl_transaction_policy', {
			type: 'string',
			defaultValue: 'permissive',
			description: 'Whether module-dispatching DDL (CREATE/DROP TABLE/INDEX, ALTER TABLE, CREATE/DROP/REFRESH MATERIALIZED VIEW) is allowed inside an explicit transaction: "permissive" (default; schema changes may escape the transaction, as today) or "strict" (refuse such DDL inside a transaction unless the module declares ddlTransactionality=transactional).',
			onChange: (event) => {
				const value = event.newValue as string;
				if (value !== 'permissive' && value !== 'strict') {
					throw new QuereusError(`Invalid ddl_transaction_policy value: ${value}. Must be "permissive" or "strict"`, StatusCode.ERROR);
				}
				log('DDL transaction policy changed to: %s', value);
			}
		});

		this.options.registerOption('destructive_apply_policy', {
			type: 'string',
			defaultValue: 'permissive',
			description: 'Which data-destroying steps `apply schema` refuses without options (allow_destructive = true): "permissive" (default; only moving a table to another module) or "strict" (also dropping a table, dropping a column, or changing a column\'s type).',
			onChange: (event) => {
				const value = event.newValue as string;
				if (value !== 'permissive' && value !== 'strict') {
					throw new QuereusError(`Invalid destructive_apply_policy value: ${value}. Must be "permissive" or "strict"`, StatusCode.ERROR);
				}
				log('Destructive apply policy changed to: %s', value);
			}
		});

		this.options.registerOption('default_collation', {
			type: 'string',
			defaultValue: 'BINARY',
			description: 'Default declared collation for columns with no explicit COLLATE (e.g. "BINARY", "NOCASE", "RTRIM", or any registered collation). Create-time authoring convenience only; the catalog stores concrete collations and persisted DDL always carries an explicit non-BINARY COLLATE.',
			onChange: (event) => {
				const value = event.newValue as string;
				const normalized = normalizeCollationName(value);
				// Validate at set time so a typo fails loudly, not at first comparison.
				// The options framework rolls the value back when onChange throws.
				if (this._getCollation(normalized) === undefined) {
					throw new QuereusError(`Unknown collation '${value}' for default_collation`, StatusCode.ERROR);
				}
				log('Default collation changed to: %s', normalized);
			}
		});

		this.options.registerOption('schema_path', {
			type: 'string',
			defaultValue: 'main',
			aliases: ['search_path'],
			description: 'Comma-separated list of schemas to search for unqualified table names',
			onChange: (event) => {
				const value = event.newValue as string;
				log('Schema search path changed to: %s', value);
			}
		});

		this.options.registerOption('trace_plan_stack', {
			type: 'boolean',
			defaultValue: false,
			description: 'Enable plan stack tracing',
		});

		this.options.registerOption('runtime_fuse_scalars', {
			type: 'boolean',
			defaultValue: true,
			description: 'Compile pure synchronous scalar expression subtrees into single fused closures ' +
				'instead of per-row sub-programs (runtime/scalar-fusion.ts). Kill switch for bisecting a ' +
				'suspected fusion bug; trace_plan_stack=true also disables fusion. Like trace_plan_stack, ' +
				'the decision is baked into a prepared statement at emit time — recompile to pick up a toggle.',
		});

		this.options.registerOption('foreign_keys', {
			type: 'boolean',
			defaultValue: true,
			aliases: ['fk_enforcement'],
			description: 'Enable foreign key constraint enforcement. When omitted, ON DELETE / ON UPDATE default to RESTRICT. ' +
				'A statement that writes while it is off marks the foreign keys it could break unverified, ' +
				'so the optimizer stops relying on them (foreign_key_info(t).verified).',
		});

		this.options.registerOption('strict_type_names', {
			type: 'boolean',
			defaultValue: true,
			description: 'When true (default), a column, mutation-context variable, ALTER ... SET DATA TYPE or CAST whose type name ' +
				'(ignoring any parameter list, so measure(3) is MEASURE) names no registered type or alias is an error. ' +
				'When false, such a name falls back to SQLite affinity rules (contains INT → INTEGER, CHAR/CLOB/TEXT → TEXT, ' +
				'REAL/FLOA/DOUB → REAL, ...) and finally BLOB. Checked when a statement is built and when a stored table is reopened.',
		});

		this.options.registerOption('nondeterministic_schema', {
			type: 'boolean',
			defaultValue: false,
			aliases: ['allow_nondeterministic_schema_expressions'],
			description: 'When true, permit non-deterministic expressions in DEFAULT, CHECK, and GENERATED ALWAYS AS clauses. ' +
				'Capture happens at the resolved-row frontier in vtab.update(); replay applies module-layer writes without re-evaluating constraints. ' +
				'Defaults to false (strict rejection) for backward compatibility.',
			onChange: (event) => {
				log('nondeterministic_schema changed to: %s', event.newValue);
			}
		});

		this.options.registerOption('materialized_view_rebuild_row_threshold', {
			type: 'number',
			defaultValue: MAINTENANCE_REBUILD_ROW_THRESHOLD,
			description: 'Largest source-row count for which a materialized view whose only sound maintenance ' +
				'strategy is a full body rebuild is accepted at create or SET MAINTAINED. A full-rebuild MV over a ' +
				'larger source is rejected (every write would re-scan the whole source). A view that exists when its ' +
				'source passes the limit stays maintained, and a warning is logged. Set to 0 to disable the check ' +
				'(accept any size). It uses the largest participating source for a multi-source body.',
			onChange: (event) => {
				// Validate at set time so a bad value fails loudly; the options framework
				// rolls the value back when onChange throws.
				const value = event.newValue as number;
				if (!Number.isFinite(value) || value < 0) {
					throw new QuereusError(
						`Invalid materialized_view_rebuild_row_threshold ${event.newValue}: must be a non-negative number (0 disables the size reject)`,
						StatusCode.ERROR,
					);
				}
				log('materialized_view_rebuild_row_threshold changed to: %s', value);
			}
		});

		// NOTE: `auto_analyze` defaults ON deliberately. The failure mode it addresses is
		// users who never learn `ANALYZE` exists (the majority of real "why is this query
		// slow" reports resolve to statistics never having been collected), so an
		// off-by-default feature would help none of them. The decline argument — a
		// maintainer preferring default-off for zero behavior change — was weighed and
		// rejected because the eventual background refresh is bounded by
		// `auto_analyze_row_limit`, a duty-cycle cooldown, and deferral while a
		// transaction is open. Revisit only if a refresh is measured interfering with
		// foreground work despite those bounds.
		this.options.registerOption('auto_analyze', {
			type: 'boolean',
			defaultValue: true,
			description: 'Track how many rows each table has had changed by committed transactions since ' +
				'statistics were last collected for it, so stale statistics can be detected and refreshed. ' +
				'When off, no counting happens at all — turning it back on mid-session resumes from whatever ' +
				'each table\'s count already was, without reconstructing the mutations missed while it was off.',
		});

		// The gate is the per-execution sink's presence, so a toggle takes effect at the next
		// execution even for a statement whose emitted plan is cached.
		this.options.registerOption('cardinality_feedback', {
			type: 'boolean',
			defaultValue: true,
			description: 'Remember the exact row count of any table a query happens to read in full, and the ' +
				'rows per key of equality lookups through non-unique indexes, and plan later statements ' +
				'against them in place of a default or outdated statistics. Turning it off forgets everything remembered.',
			onChange: (event) => {
				if (!event.newValue) this.cardinalityFeedbackManager.clear();
			},
		});

		this.options.registerOption('auto_analyze_min_mutations', {
			type: 'number',
			defaultValue: 500,
			description: 'Absolute floor for the auto-analyze staleness threshold: a table is never considered ' +
				'stale until at least this many distinct rows have changed since its last statistics refresh. ' +
				'Governs on its own for a never-analyzed table, whose known row count is 0.',
			onChange: (event) => {
				// Validate at set time so a bad value fails loudly; the options framework
				// rolls the value back when onChange throws.
				const value = event.newValue as number;
				if (!Number.isInteger(value) || value <= 0) {
					throw new QuereusError(
						`Invalid auto_analyze_min_mutations ${event.newValue}: must be a positive integer`,
						StatusCode.ERROR,
					);
				}
				log('auto_analyze_min_mutations changed to: %s', value);
			}
		});

		this.options.registerOption('auto_analyze_ratio', {
			type: 'number',
			defaultValue: 0.2,
			description: 'Fraction of the known row count of a table that must change before its statistics are ' +
				'considered stale. Combined with auto_analyze_min_mutations as ' +
				'max(min_mutations, ratio * knownRowCount).',
			onChange: (event) => {
				const value = event.newValue as number;
				if (!Number.isFinite(value) || value <= 0) {
					throw new QuereusError(
						`Invalid auto_analyze_ratio ${event.newValue}: must be a finite number greater than 0`,
						StatusCode.ERROR,
					);
				}
				log('auto_analyze_ratio changed to: %s', value);
			}
		});

		this.options.registerOption('auto_analyze_row_limit', {
			type: 'number',
			defaultValue: 100000,
			description: 'Largest table (in known rows) an automatic statistics refresh will scan. A larger ' +
				'table is left to an explicit ANALYZE. Set to 0 to disable the size cap.',
			onChange: (event) => {
				const value = event.newValue as number;
				if (!Number.isFinite(value) || value < 0) {
					throw new QuereusError(
						`Invalid auto_analyze_row_limit ${event.newValue}: must be a non-negative number (0 disables the size cap)`,
						StatusCode.ERROR,
					);
				}
				log('auto_analyze_row_limit changed to: %s', value);
			}
		});
	}

	/** @internal Registers default built-in SQL functions */
	private registerBuiltinFunctions(): void {
		const mainSchema = this.schemaManager.getMainSchema();
		// Built-ins auto-qualify as REPLICABLE: Quereus implements its own collation,
		// case-folding, and numeric formatting, so a deterministic builtin is
		// bit-identical across peers' JS engines (see BaseFunctionSchema.replicable).
		// This is the single seam that *knows* a schema is a builtin, so stamping here
		// auto-qualifies all of them without editing ~100 definitions and without
		// defaulting UDFs to replicable. Non-deterministic builtins (random, now, …) are
		// stamped too — harmless, since the determinism gate rejects them first. Spread a
		// COPY so the shared exported BUILTIN_FUNCTIONS constants are never mutated.
		BUILTIN_FUNCTIONS.forEach(funcDef => {
			try {
				const registered = { ...funcDef, replicable: true };
				mainSchema.addFunction(registered);
				this.builtinFunctionSchemas.add(registered);
			} catch (e) {
				errorLog(`Failed to register built-in function ${funcDef.name}/${funcDef.numArgs}: %O`, e);
			}
		});
		log(`Registered ${BUILTIN_FUNCTIONS.length} built-in functions.`);
	}

	/** @internal Registers default collation sequences */
	private registerDefaultCollations(): void {
		// Register the built-in collations into per-instance registry, paired
		// with their key normalizers so they can back compound indexes. Stamped
		// `replicable: true` — the built-ins are pure JS string operations (a code-point
		// scan, locale-independent `toLowerCase()`, ASCII-space trim), so they are
		// bit-identical across peers' JS engines, exactly parallel to why built-in
		// functions auto-qualify (see registerBuiltinFunctions). This is the single
		// seam that *knows* a collation is a builtin.
		//
		// Also stamped `orderPreserving: true`: each built-in comparator orders its
		// operands' NORMALIZED forms by Unicode CODE POINT (BINARY's normalizer is the
		// identity, NOCASE's is `toLowerCase()`, RTRIM's an ASCII-space right-trim), and
		// code-point order IS the order a memcmp of those forms' UTF-8 bytes produces —
		// see {@link import('../util/comparison.js').compareCodePoints} and
		// {@link _isCollationOrderPreserving}.
		const builtins: Array<[string, CollationEntry]> = [
			['BINARY', { comparator: BINARY_COLLATION, normalizer: BUILTIN_NORMALIZERS.BINARY, replicable: true, orderPreserving: true }],
			['NOCASE', { comparator: NOCASE_COLLATION, normalizer: BUILTIN_NORMALIZERS.NOCASE, replicable: true, orderPreserving: true }],
			['RTRIM', { comparator: RTRIM_COLLATION, normalizer: BUILTIN_NORMALIZERS.RTRIM, replicable: true, orderPreserving: true }],
		];
		for (const [name, entry] of builtins) {
			this.collations.set(name, entry);
			this.builtinCollationEntries.add(entry);
		}
		log("Default collations registered (BINARY, NOCASE, RTRIM)");
	}

	/**
	 * Prepares an SQL statement for execution.
	 *
	 * @param sql The SQL string to prepare.
	 * @param paramsOrTypes Optional parameter values (to infer types) or explicit type map.
	 *   - If SqlParameters: Parameter types are inferred from the values
	 *   - If Map<string|number, ScalarType>: Explicit type hints for parameters
	 *   - If undefined: Parameters default to TEXT type
	 * @returns A Statement object.
	 * @throws QuereusError on failure (e.g., syntax error).
	 *
	 * @example
	 * // Infer types from initial values
	 * const stmt = db.prepare('INSERT INTO users (id, name) VALUES (?, ?)', [1, 'Alice']);
	 *
	 * @example
	 * // Explicit param types
	 * const types = new Map([
	 *   [1, { typeClass: 'scalar', logicalType: INTEGER_TYPE, nullable: false }],
	 *   [2, { typeClass: 'scalar', logicalType: TEXT_TYPE, nullable: false }]
	 * ]);
	 * const stmt = db.prepare('INSERT INTO users (id, name) VALUES (?, ?)', types);
	 */
	prepare(sql: string, paramsOrTypes?: SqlParameters | SqlValue[] | Map<string | number, ScalarType>): Statement {
		this.checkOpen();
		log('Preparing SQL (new runtime): %s', sql);

		// Statement constructor defers planning/compilation until first step or explicit compile()
		const stmt = new Statement(this, sql, 0, paramsOrTypes);

		this.statements.add(stmt);
		return stmt;
	}

	/**
	 * Executes a query and returns the first result row as an object.
	 * The execution is serialized through the mutex and wrapped in an implicit
	 * transaction when in autocommit mode.
	 *
	 * @param sql The SQL query string to execute.
	 * @param params Optional parameters to bind.
	 * @param options Optional execution options (e.g. an `AbortSignal` for
	 *   cooperative cancellation — checked before preparing and at the row
	 *   boundary while the first row is produced; or `readConcurrency:
	 *   'committed'` to run an eligible read-only query mutex-free against
	 *   committed state — honored via `Statement.get`).
	 * @returns A Promise resolving to the first result row as an object, or undefined if no rows.
	 * @throws QuereusError on failure (an `AbortError` if the signal fired).
	 */
	async get(sql: string, params?: SqlParameters | SqlValue[], options?: StatementOptions): Promise<Record<string, SqlValue> | undefined> {
		this.checkOpen();
		// Pre-flight cancellation before preparing/planning.
		throwIfAborted(options?.signal);
		const stmt = this.prepare(sql, params);
		try {
			// Params were already bound (and their types inferred) by prepare();
			// don't re-pass them or stmt.get() would rebind + re-validate every value.
			return await stmt.get(undefined, options);
		} finally {
			await stmt.finalize();
		}
	}

	// ============================================================================
	// Statement Execution - Core Infrastructure
	// ============================================================================

	/**
	 * Acquires the execution mutex and returns a release function.
	 * All statement execution is serialized through this mutex to prevent
	 * concurrent transactions from interfering with each other.
	 * This matches SQLite's behavior of serializing database access.
	 *
	 * The release function frees the mutex before returning. Its promise settles once
	 * the watch handlers fired during this hold have finished, and never rejects, so
	 * awaiting it in a `finally` cannot replace the error a statement threw.
	 * @internal
	 */
	async _acquireExecMutex(): Promise<() => Promise<void>> {
		const releaseMutex = await this.takeExecMutex();
		try {
			// close() takes the mutex after everyone already queued for it, so a caller that
			// was waiting gets it with the database closed and must not run.
			this.checkOpen();
			// Every serialized statement passes through here, so a host whose async
			// generators cannot release this mutex on early exit is refused before it
			// does any work. Checked after taking the slot so the one-time probe cannot
			// reorder waiters; a sync no-op once verified.
			const supportCheck = ensureAsyncGeneratorCleanupSupported();
			if (supportCheck) await supportCheck;
		} catch (e) {
			await releaseMutex();
			throw e;
		}
		return releaseMutex;
	}

	/**
	 * {@link _acquireExecMutex} at a moment when no transaction is open. Waits without the
	 * mutex, since the transaction needs it to end.
	 *
	 * NOTE: a caller already queued for the mutex when the transaction ends goes first, and if
	 * that is a `begin` the wait starts over. Callers that always keep one queued would keep
	 * this waiting; if that shows up, hand the mutex to the waiter when the transaction ends.
	 */
	private async acquireExecMutexOutsideTransaction(): Promise<() => Promise<void>> {
		for (;;) {
			const releaseMutex = await this._acquireExecMutex();
			// Every statement ends its implicit transaction before it releases the mutex, so
			// one found open here spans statements and ends only when its owner ends it.
			if (!this.transactionManager.isInTransaction()) return releaseMutex;
			const ended = this.transactionManager.whenTransactionEnds();
			await releaseMutex();
			await ended;
		}
	}

	/**
	 * Waits for the execution mutex and returns its release, with no closed check: the
	 * part of {@link _acquireExecMutex} that {@link close} uses for its own teardown.
	 */
	private async takeExecMutex(): Promise<() => Promise<void>> {
		const previousMutex = this.execMutex;
		let releaseMutex: () => void;
		this.execMutex = new Promise<void>(resolve => {
			releaseMutex = resolve;
		});
		await previousMutex;
		// Mark the mutex held from acquisition until the returned release runs, so a
		// re-entrant caller can detect it (see _isExecuting). The wrapper decrements
		// at most once even if release is invoked more than once.
		this.execMutexDepth++;
		const watchHandlers: Promise<void>[] = [];
		this.watchHandlersOfHold = watchHandlers;
		let released = false;
		return async () => {
			if (!released) {
				released = true;
				this.execMutexDepth--;
				this.watchHandlersOfHold = null;
			}
			releaseMutex!();
			// NOTE: a statement's abort signal does not end this wait, because the statement
			// has already finished; if a host needs abort to bound a slow handler, race the
			// wait against the signal in `_withMutex` and `serializedIteration`.
			await Promise.all(watchHandlers);
		};
	}

	/**
	 * True while the exec mutex is held — i.e. a statement (`exec`/`eval`), an
	 * external-change ingest, or an MV-refresh sweep is in flight. A caller that
	 * would re-enter the engine (acquire the mutex again) from inside such a context
	 * — e.g. a `notifyLensDeployment` module listener whose work calls
	 * `ingestExternalRowChanges` — MUST check this and defer that work to run after
	 * the current statement releases the mutex; re-entering synchronously deadlocks
	 * on the chained mutex. Deliberately part of the consumable type surface (kept out
	 * of the internal-only set) so a basis-backing host in another package can make
	 * that defer-vs-await decision.
	 */
	_isExecuting(): boolean {
		return this.execMutexDepth > 0;
	}

	/**
	 * @internal True when this optimized block may run on the mutex-free
	 * committed-read path. Pure predicate — no side effects, no awaits. All of
	 * the following must hold, else the caller falls back to the serialized path
	 * (falling back is always correct, so this never throws):
	 *
	 * - No EXPLICIT transaction is open. A read inside a user `BEGIN` must see
	 *   the transaction's own writes, so it always serializes. An *implicit*
	 *   transaction (another statement's in-flight autocommit wrapper — including
	 *   one parked in its virtual-table commit, the motivating case) does NOT
	 *   disqualify: the committed read never joins it and serves the last
	 *   committed state.
	 * - Every statement in the block is relational (row-producing). Transaction
	 *   control and DDL lower to void nodes whose `physical.readonly` does not
	 *   model their engine-level effects, so `readonly` alone is not a safe gate.
	 * - No node in any statement's subtree has side effects.
	 * - Every {@link TableReferenceNode} resolves to a module declaring
	 *   `readCommittedSnapshot` (universal, not existential — one unqualified
	 *   table makes the whole block serialize). Checked on the OPTIMIZED plan, so
	 *   tables reached through views and materialized views are covered.
	 * - No `apply schema` migration is running (see {@link _setSchemaMigration}). It
	 *   gives up the thread between its steps, so a read compiled then could see a
	 *   table or column that a later failing step takes back, which is not a commit
	 *   boundary. Same cost as an atomic `exec` batch: the read waits for the outcome.
	 * - No table-valued function is called. A TVF reaches its data outside the
	 *   `TableReferenceNode` gate above, and `TableFunctionCallNode` reports
	 *   `readonly: true` unconditionally, so neither of the other checks can see
	 *   what it does — `execution_trace('insert ...')`, for one, prepares and
	 *   runs arbitrary SQL. Fail closed, matching the module contract's
	 *   opt-in-or-serialize discipline.
	 * - No materialized view is read whose behind-its-sources state ended in the
	 *   transaction still open: plans already read its stored rows, but the committed
	 *   ones are still those from before the refresh.
	 *
	 * Evaluated at routing time; a `BEGIN` landing after routing does not
	 * invalidate an in-flight concurrent read — that read is already pinned to a
	 * committed snapshot and simply does not see the new transaction's writes,
	 * which is the documented semantics.
	 *
	 * NOTE: deliberately no plan-time schema gate beyond the migration check above.
	 * `Statement.compile()` is synchronous, so it cannot observe one half-applied DDL
	 * statement (a multi-step apply is what that check is for), captured schema
	 * objects re-validate at execution start, and for the long window (the scan
	 * itself) the `readCommittedSnapshot` obligation requires the module to keep
	 * serving its pinned snapshot across concurrent DDL. A shared/exclusive gate
	 * becomes necessary only if a module that cannot pin across DDL ever wants
	 * onto this path — see backlog/debt-concurrent-reads-schema-gate.
	 */
	_isConcurrentReadEligible(block: BlockNode): boolean {
		if (!this.isOpen || this._schemaMigration || this._isExplicitTransaction()) return false;
		if (block.statements.length === 0) return false;
		return block.statements.every(stmt =>
			isRelationalNode(stmt) && this.isCommittedReadSafeSubtree(stmt));
	}

	/**
	 * @internal Single walk over one optimized statement tree: rejects on any
	 * side-effecting node, any table-valued function call, any table whose
	 * module does not declare `readCommittedSnapshot`, or any view whose refreshed
	 * rows are not committed yet. See {@link _isConcurrentReadEligible} for why each
	 * is disqualifying.
	 */
	private isCommittedReadSafeSubtree(root: PlanNode): boolean {
		const openTransaction = this._openTransactionId();
		const stack: PlanNode[] = [root];
		while (stack.length > 0) {
			const node = stack.pop()!;
			if (PlanNode.hasSideEffects(node.physical)) return false;
			// NOTE: rejects every TVF, pure ones (`json_each`) included, because no
			// declaration distinguishes them from `execution_trace`, which runs
			// arbitrary SQL. If a pure TVF ever needs this path, add an explicit
			// opt-in flag to the table-valued function schema and gate on it here.
			if (node.nodeType === PlanNodeType.TableFunctionCall) return false;
			if (node instanceof TableReferenceNode) {
				if (!getModuleReadCommittedSnapshot(node.vtabModule)) return false;
				const endedIn = node.tableSchema.derivation?.behind.endedInTransaction;
				if (endedIn !== undefined && endedIn === openTransaction) return false;
			}
			for (const child of node.getChildren()) {
				stack.push(child);
			}
		}
		return true;
	}

	/**
	 * @internal Records that a mutex-free committed read has started, so {@link close} stops
	 * it and waits for its teardown. Refuses a closed database. The read calls
	 * {@link _endCommittedRead} in its `finally`, once its scan connections are released.
	 */
	_beginCommittedRead(read: InterruptibleIteration<Row>): void {
		this.checkOpen();
		this.committedReads.add(read);
	}

	/** @internal See {@link _beginCommittedRead}. */
	_endCommittedRead(read: InterruptibleIteration<Row>): void {
		this.committedReads.delete(read);
	}

	/**
	 * @internal The signal a statement's runtime context carries: the caller's, joined with
	 * the one {@link close} aborts, so close() stops a running statement at its next row.
	 * Dispose it when the statement ends.
	 */
	_statementSignal(callerSignal: AbortSignal | undefined): CombinedAbortSignal {
		return combineAbortSignals(callerSignal, this.closeController.signal);
	}

	/**
	 * Runs a statement with the execution mutex held, which serializes all database access.
	 * Returns once the schema changes it made are saved.
	 * @internal
	 */
	private async _withMutex<T>(executor: () => Promise<T>, outsideTransaction = false): Promise<T> {
		return await this._holdingMutex(async () => {
			let failed = true;
			try {
				const result = await executor();
				failed = false;
				return result;
			} finally {
				if (this.schemaChangedSinceSave) await this.finishSavingSchemaChanges(failed);
			}
		}, outsideTransaction);
	}

	/**
	 * @internal Runs `work` in one hold of the execution mutex, which with `outsideTransaction`
	 * starts only once no transaction is open.
	 */
	async _holdingMutex<T>(work: () => Promise<T>, outsideTransaction = false): Promise<T> {
		const releaseMutex = outsideTransaction
			? await this.acquireExecMutexOutsideTransaction()
			: await this._acquireExecMutex();
		try {
			return await work();
		} finally {
			await releaseMutex();
		}
	}

	/** Resolves once every module has saved the schema changes announced so far; rejects if one could not. */
	private async whenSchemaChangesSaved(): Promise<void> {
		// Cleared first: a change announced during the wait is not covered by it.
		this.schemaChangedSinceSave = false;
		await whenSchemaPersisted(this);
	}

	/**
	 * The end of a statement that changed the schema, after its implicit transaction and before
	 * the mutex is released. A failure to save fails the statement, unless it has already
	 * `failed` with an error of its own.
	 */
	private async finishSavingSchemaChanges(failed: boolean): Promise<void> {
		// The close() that stopped it saves next, and can report a failure this could only log.
		if (failed && !this.isOpen) return;
		try {
			await this.whenSchemaChangesSaved();
		} catch (e) {
			if (!failed) throw e;
			errorLog('A schema change was not saved, after a statement that failed: %O', e);
		}
	}

	/**
	 * @internal Runs a statement's iteration under the execution mutex, held from before
	 * the first row until its implicit transaction has finished, commit included. A closed
	 * database or an aborted signal is refused before the mutex is taken, and a generator
	 * that is never started runs none of this, so neither case can touch a transaction.
	 * {@link close} can stop the iteration while it holds the mutex (see
	 * {@link InterruptibleIteration}). `workLimit` bounds everything up to and including
	 * that commit.
	 */
	_iterateSerialized<T>(body: () => AsyncIterable<T>, signal?: AbortSignal, workLimit?: number): AsyncIterableIterator<T> {
		return new InterruptibleIteration<T>(iteration => this.serializedIteration(body, signal, workLimit, iteration));
	}

	private async *serializedIteration<T>(body: () => AsyncIterable<T>, signal: AbortSignal | undefined, workLimit: number | undefined, iteration: InterruptibleIteration<T>): AsyncGenerator<T> {
		this.checkOpen();
		throwIfAborted(signal);
		assertWorkLimit(workLimit);
		const releaseMutex = await this._acquireExecMutex();
		let failed = false;
		try {
			// Registered and checked in one synchronous step: a close() that ran after the
			// acquire's own check missed this iteration, so it must stop here instead.
			this.serializedIterations.add(iteration);
			this.checkOpen();
			this.statementWorkBudget = createWorkBudget(workLimit);
			yield* this._iterateFinalizing(body);
		} catch (e) {
			failed = true;
			throw asOverrun(this.statementWorkBudget, e);
		} finally {
			this.statementWorkBudget = undefined;
			this.serializedIterations.delete(iteration);
			// NOTE: this release follows awaits in `finally` blocks, so it relies on
			// spec-conformant return() handling; hosts that drop it are refused by
			// ensureAsyncGeneratorCleanupSupported() before any statement runs.
			try {
				if (this.schemaChangedSinceSave) await this.finishSavingSchemaChanges(failed);
			} finally {
				await releaseMutex();
			}
		}
	}

	/**
	 * @internal Runs `body`, then finalizes the implicit transaction once it ends. The
	 * row source unwinds first. An early `return()` skips the `catch`, so stopping a
	 * statement early commits it — unless closing the row source throws (a DML
	 * statement's end-of-statement work failing), which lands in the `catch` and rolls
	 * back. A failing commit or rollback replaces any error
	 * `body` threw. Caller holds the execution mutex.
	 *
	 * NOTE: a separate generator so the nested trace path can share it, which costs one
	 * more `yield*` layer per row (one 300k-row series: 616 to 681 ns/row against the old
	 * wrapper). If that shows up in scan profiles, inline it into `serializedIteration`.
	 */
	async *_iterateFinalizing<T>(body: () => AsyncIterable<T>): AsyncGenerator<T> {
		let failed = false;
		let failure: unknown;
		try {
			yield* body();
		} catch (e) {
			failed = true;
			failure = e;
			throw e;
		} finally {
			await this._finalizeImplicitTransaction(!failed, failure);
		}
	}

	// ============================================================================
	// Work Limit - docs/runtime-work-limit.md
	// ============================================================================

	/** See {@link _statementWorkBudget}. */
	private statementWorkBudget: WorkBudget | undefined;

	private workLimitSavepointCounter = 0;

	/**
	 * @internal The work budget of the statement holding the execution mutex, if it has one.
	 * Every run nested in that statement counts against it, so whoever builds a
	 * {@link RuntimeContext} for one takes it from here. Work with a mutex hold of its own
	 * finds none and is not limited. A committed read holds no mutex and must not ask: the
	 * budget here is another statement's.
	 */
	_statementWorkBudget(): WorkBudget | undefined {
		return this.statementWorkBudget;
	}

	/**
	 * @internal Runs work that must finish whatever the statement has spent: an undo, or the
	 * steps past a point of no return. Stopping it would leave the damage in place.
	 */
	async _withoutWorkLimit<T>(work: () => Promise<T>): Promise<T> {
		const budget = this.statementWorkBudget;
		this.statementWorkBudget = undefined;
		try {
			return await work();
		} finally {
			this.statementWorkBudget = budget;
		}
	}

	/**
	 * Runs one statement of an `exec` batch, with the commit that ends it, under a budget of
	 * its own. {@link serializedIteration} does the same for a row iteration. Caller holds the
	 * execution mutex.
	 */
	private async underWorkLimit<T>(limit: number | undefined, work: () => Promise<T>): Promise<T> {
		this.statementWorkBudget = createWorkBudget(limit);
		try {
			return await work();
		} catch (e) {
			throw asOverrun(this.statementWorkBudget, e);
		} finally {
			this.statementWorkBudget = undefined;
		}
	}

	/**
	 * @internal Opens the savepoint that undoes a writing statement stopped by its work limit, and
	 * returns what closes it once the statement's rows have ended, however they ended. Undefined
	 * without a limit, and for a run nested in a statement that has one open.
	 *
	 * The savepoints a write executor keeps cannot do this. The limit can pass on a row the
	 * executor has yielded, which closes it like a consumer that stopped reading and so keeps its
	 * rows, or after it has finished, in the statement that reads its `returning`. `or fail` keeps
	 * rows too.
	 */
	async _openWorkLimitSavepoint(budget: WorkBudget | undefined): Promise<(() => Promise<void>) | undefined> {
		if (!budget || budget.undoable) return undefined;
		const name = `__work_limit_${this.workLimitSavepointCounter++}`;
		await this._createSavepointBroadcast(name);
		budget.undoable = true;
		return async () => {
			budget.undoable = false;
			if (!isOverspent(budget)) {
				await this._releaseSavepointBroadcast(name);
				return;
			}
			await this._rollbackAndReleaseSavepointBroadcast(name);
			// Replaces whatever the statement raised: the implicit transaction commits after a
			// FailConflictError, and nothing of this statement is left to commit.
			throw new WorkLimitError(budget.limit);
		};
	}

	/** Gives the next statement of a multi-statement `eval` the whole limit again. */
	private renewWorkBudget(): void {
		this.statementWorkBudget = createWorkBudget(this.statementWorkBudget?.limit);
	}

	// ============================================================================
	// Transaction Control - Delegated to TransactionManager
	// ============================================================================

	/**
	 * Begins a transaction on all active connections.
	 * @internal
	 */
	async _beginTransaction(source: 'explicit' | 'implicit'): Promise<void> {
		await this.transactionManager.beginTransaction(source);
	}

	/**
	 * Commits the current transaction on all connections.
	 * @internal
	 */
	async _commitTransaction(): Promise<void> {
		await this.transactionManager.commitTransaction();
	}

	/**
	 * Rolls back the current transaction on all connections.
	 * @internal
	 */
	async _rollbackTransaction(): Promise<void> {
		await this.transactionManager.rollbackTransaction();
	}

	/**
	 * Ensures we're in a transaction. If in autocommit mode, starts an implicit transaction.
	 * @internal
	 */
	async _ensureTransaction(): Promise<void> {
		await this.transactionManager.ensureTransaction();
	}

	/**
	 * Commits if we're in an implicit transaction.
	 * @internal
	 */
	async _autocommitIfNeeded(): Promise<void> {
		await this.transactionManager.autocommitIfNeeded();
	}

	/**
	 * Rolls back if we're in an implicit transaction (on error).
	 * @internal
	 */
	async _autorollbackIfNeeded(): Promise<void> {
		await this.transactionManager.autorollbackIfNeeded();
	}

	/**
	 * Runs `work` in an implicit transaction of its own, committed when it returns and rolled
	 * back when it throws. Inside an explicit transaction it joins that one and ends nothing.
	 * Caller holds the execution mutex.
	 */
	private async inImplicitTransaction<T>(work: () => Promise<T>): Promise<T> {
		try {
			await this._ensureTransaction();
			const result = await work();
			if (this._isImplicitTransaction()) await this._commitTransaction();
			return result;
		} catch (err) {
			if (this._isImplicitTransaction()) await this._rollbackTransaction();
			throw err;
		}
	}

	/**
	 * @internal {@link inImplicitTransaction} for engine work that no statement started. Takes
	 * the execution mutex, so calling it from inside a statement deadlocks.
	 *
	 * It rejects only if `work` did not commit, and callers undo their own part then. So it does
	 * not wait for schema changes to be saved; the next statement or {@link close} does.
	 */
	async _runInImplicitTransaction<T>(work: () => Promise<T>): Promise<T> {
		return await this._holdingMutex(() => this.inImplicitTransaction(work));
	}

	/**
	 * Checks if we're currently in an implicit transaction. Kept on the consumable type
	 * surface, like {@link _isExecuting}.
	 */
	_isImplicitTransaction(): boolean {
		return this.transactionManager.isImplicitTransaction();
	}

	/**
	 * Whether a transaction that spans statements is open, which is what a call with
	 * `outsideTransaction` waits for. `getAutocommit()` cannot tell: it also reads false
	 * inside the implicit transaction of a single autocommit statement, DDL included. On the
	 * consumable type surface, like {@link _isImplicitTransaction}, and unlike
	 * `getAutocommit()` also answers once the database is closed, so a timer may ask.
	 */
	_isExplicitTransaction(): boolean {
		return this.transactionManager.getTransactionSource() === 'explicit';
	}

	/**
	 * Commits or rolls back an implicit transaction based on success.
	 * No-op if no implicit transaction is active — except when `error` is a
	 * RollbackConflictError (OR ROLLBACK), in which case we unconditionally
	 * roll back the active transaction (implicit or explicit) per SQLite
	 * semantics. FailConflictError commits prior rows even though the
	 * statement aborted (per OR FAIL semantics).
	 *
	 * Caller holds the execution mutex, and throws otherwise. Nothing records who
	 * opened a transaction: holding the mutex is what makes an open implicit
	 * transaction the caller's own, because every statement finalizes before it
	 * releases the mutex. Outside the mutex this could end another statement's
	 * transaction, including one that is partway through committing.
	 * @internal
	 */
	async _finalizeImplicitTransaction(success: boolean, error?: unknown): Promise<void> {
		if (this.execMutexDepth === 0) {
			throw new QuereusError('Implicit transaction finalized without holding the execution mutex', StatusCode.INTERNAL);
		}

		// OR ROLLBACK: roll back any active transaction (implicit or explicit).
		if (!success && error instanceof RollbackConflictError) {
			if (this.transactionManager.isInTransaction()) {
				await this._rollbackTransaction();
			}
			return;
		}

		// OR FAIL: commit prior rows even though the statement aborted.
		const effectiveSuccess = success || error instanceof FailConflictError;

		if (this.transactionManager.isImplicitTransaction()) {
			if (effectiveSuccess) {
				await this._commitTransaction();
			} else {
				await this._rollbackTransaction();
			}
		}
	}

	/**
	 * Upgrades an implicit transaction to explicit.
	 * @internal
	 */
	_upgradeToExplicitTransaction(): void {
		this.transactionManager.upgradeToExplicitTransaction();
	}

	/**
	 * @internal
	 * Executes a single AST statement. Does not manage mutex or transactions.
	 * Used as the innermost execution primitive.
	 */
	private async _executeSingleStatement(statementAst: AST.Statement, params?: SqlParameters | SqlValue[], signal?: AbortSignal): Promise<void> {
		// The next step of a running `apply schema` or `exec` batch gets here after close()
		// began: close() waits for the mutex holder to stop rather than stopping it outright.
		this.checkOpen();
		// Pre-flight cancellation: reject before building/optimizing the plan.
		throwIfAborted(signal);

		// Normalize once, up front: this is the fifth parameter ingress site alongside
		// the three in Statement and change-scope's bindParameters. It collapses each
		// parameter onto one key spelling and canonicalizes values (a safe-range bigint
		// narrows to number, R1 — util/numeric-canonical.ts); without it `db.exec(sql,
		// [5n])` would carry an uncanonicalized value all the way into a write, and
		// `db.exec(sql, {':p': 1})` would never resolve `:p`. Done BEFORE _buildPlan so
		// the plan is typed from the same keys the runtime will look up.
		const boundArgs = params === undefined ? emptyBoundParams() : normalizeBoundParams(params, 'exec');

		const { plan } = this._buildPlan([statementAst], params === undefined ? undefined : boundArgs);

		if (plan.statements.length === 0) return; // No-op for this AST

		const optimizedPlan = this.optimizer.optimize(plan, this) as BlockNode;
		const writes = findPlanWrite(optimizedPlan) !== undefined;
		const emissionContext = new EmissionContext(this);
		const rootInstruction = emitPlanNode(optimizedPlan, emissionContext);
		const scheduler = new Scheduler(rootInstruction);

		const scanConnections = new Map<symbol, VirtualTable>();
		const cardinalityObservations = this._beginCardinalityObservations();
		const runtimeSignal = this._statementSignal(signal);
		const runtimeCtx: RuntimeContext = {
			db: this,
			stmt: undefined,
			params: boundArgs,
			context: createStrictRowContextMap(),
			tableContexts: wrapTableContextsStrict(new Map()),
			tracer: this.instructionTracer,
			enableMetrics: this.options.getBooleanOption('runtime_stats'),
			signal: runtimeSignal.signal,
			scanConnections,
			cardinalityObservations,
			workBudget: this.statementWorkBudget,
			foldedEvaluations: new Map(),
		};

		try {
			// In autocommit, a writing statement opens its implicit transaction before the
			// scheduler evaluates anything. The scheduler computes an instruction's
			// synchronous parameters before running it, so a `values` row's expressions
			// would otherwise run ahead of the DML emitter's own `_ensureTransaction`, and
			// a function answering from the open transaction would find none. The caller
			// finalizes it, as before. Read-only statements still open nothing.
			// NOTE: accepted tradeoff — a write the run never reaches (a `returning` subquery
			// in an untaken `case` branch) still opens and commits an empty transaction;
			// harmless, so the plan-level test was kept over tracking reachability.
			if (writes) await this._ensureTransaction();
			const closeWorkLimitSavepoint = writes ? await this._openWorkLimitSavepoint(runtimeCtx.workBudget) : undefined;
			try {
				const result = await scheduler.run(runtimeCtx);
				// A row-returning statement does its work only as its rows are pulled. `exec` wants
				// none of them, but it does want the work — an un-drained stream means the statement
				// never ran at all. Drain and discard, checking the abort signal at row boundaries the
				// way Statement._iterateWithSignal does.
				if (isAsyncIterable<Row>(result)) {
					for await (const _row of result) {
						throwIfAborted(runtimeSignal.signal);
					}
				}
			} finally {
				await closeWorkLimitSavepoint?.();
			}
		} finally {
			runtimeSignal.dispose();
			await closeFoldedEvaluations(runtimeCtx);
			for (const vtab of scanConnections.values()) {
				await disconnectVTable(runtimeCtx, vtab);
			}
			this._publishCardinalityObservations(cardinalityObservations, false);
		}
	}

	/**
	 * @internal
	 * Executes a batch of AST statements sequentially.
	 * Does not manage mutex or transactions - caller must handle that.
	 */
	private async _executeStatementBatch(batch: AST.Statement[], params?: SqlParameters | SqlValue[]): Promise<void> {
		for (const statementAst of batch) {
			await this._executeSingleStatement(statementAst, params);
		}
	}

	/**
	 * Parses SQL into a statement batch.
	 * @internal
	 */
	_parseSql(sql: string): AST.Statement[] {
		return new Parser().parseAll(sql);
	}

	// ============================================================================
	// Statement Execution - Public API
	// ============================================================================

	/**
	 * Executes one or more SQL statements directly.
	 * Statements are serialized through the execution mutex. In autocommit, a
	 * statement that writes begins its implicit transaction before evaluating any of
	 * its expressions; DDL begins one when it runs; a read-only statement opens none. Each
	 * statement is its own implicit-transaction boundary — matching SQLite's
	 * autocommit semantics, where every statement either commits on success or
	 * rolls back on failure independently of its sibling statements in the same
	 * `exec` batch. Statements running inside an explicit transaction (user
	 * `BEGIN`) are NOT auto-committed per-statement; they remain part of the
	 * surrounding explicit transaction until the user issues `COMMIT` or
	 * `ROLLBACK`. Two conflict actions change this: `ROLLBACK` also ends an explicit
	 * transaction, and `FAIL` commits an implicit one to keep the rows before its
	 * violation (see `docs/sql-dml.md`).
	 *
	 * `options.readConcurrency` is IGNORED here: `exec` returns no rows, so a
	 * concurrent committed read through it would have no consumer, and its
	 * per-statement implicit-transaction loop is exactly the machinery the
	 * mutex-free path must not touch. Use `get`/`eval` for concurrent reads.
	 *
	 * Every statement runs to completion, including row-returning ones (`select`,
	 * `values`, `explain`, ...) — their rows are pulled and discarded so any side
	 * effects and errors the query produces still happen. A caller passing a
	 * row-returning query pays for the full scan and sees any error it raises,
	 * but never sees the rows themselves; use `get`/`eval` to consume them.
	 *
	 * `options.transaction` opts the whole batch into ONE explicit transaction,
	 * begun and committed under a single hold of the execution mutex — the
	 * supported way to make a multi-statement batch atomic. Hand-rolling it as
	 * `begin` / … / `commit` is not equivalent on a `Database` more than one
	 * caller shares: those are separate mutex acquisitions, so another caller's
	 * statement can land inside the transaction and be rolled back with it. Under
	 * the option the SQL itself may not spell `begin`, `commit`, or a bare
	 * `rollback` (`MisuseError`); savepoint statements nest inside the batch's
	 * transaction and stay allowed.
	 *
	 * `options.outsideTransaction` makes the call wait for a transaction that is open to
	 * end, instead of running inside it (see {@link runOutsideTransaction}). It applies to
	 * the start of the batch only: a `begin` in the SQL opens a transaction as usual.
	 *
	 * @param sql The SQL string(s) to execute.
	 * @param params Optional parameters to bind.
	 * @param options Optional execution options (e.g. an `AbortSignal` for
	 *   cooperative cancellation — checked before each statement and at row
	 *   boundaries during execution; `transaction` for an atomic batch;
	 *   `outsideTransaction` to wait for an open transaction to end; `workLimit` to bound
	 *   the rows each statement of the batch may process).
	 * @returns A Promise resolving when execution completes.
	 * @throws QuereusError on failure (an `AbortError` if the signal fired, a
	 *   `TransactionActiveError` if `transaction` is set and a transaction is
	 *   already open).
	 */
	async exec(sql: string, params?: SqlParameters, options?: ExecOptions): Promise<void> {
		this.checkOpen();
		log('Executing SQL block: %s', sql);

		const signal = options?.signal;
		// Pre-flight cancellation before acquiring the mutex / parsing.
		throwIfAborted(signal);
		assertWorkLimit(options?.workLimit);

		const batch = this._parseSql(sql);
		if (batch.length === 0) return;

		if (options?.transaction) {
			// Refused before the mutex is taken, so a rejected batch leaves the
			// database indistinguishable from never having been called.
			assertNoTransactionControl(batch);
			await this._withMutex(() => this._execBatchAsTransaction(batch, params, signal, options?.workLimit), options.outsideTransaction);
			return;
		}

		await this._withMutex(() => this._execBatchAutocommit(batch, params, signal, options?.workLimit), options?.outsideTransaction);
	}

	/**
	 * Runs each statement in its own implicit-transaction scope: matches SQLite
	 * autocommit semantics so a later statement's failure (e.g. OR ABORT) does NOT
	 * roll back prior statements that already successfully committed. Finalization
	 * goes through {@link _finalizeImplicitTransaction}, the same rules the
	 * `Statement` paths use: statements inside an explicit `BEGIN…COMMIT` block,
	 * including ones that follow a mid-batch `BEGIN`, stay open unless OR ROLLBACK
	 * ends the transaction, and OR FAIL commits the rows that preceded its violation.
	 * Caller holds the execution mutex.
	 *
	 * A commit that fails has already cleared the transaction manager's state, so the
	 * catch does not roll back a second time. A commit failing under OR FAIL replaces
	 * the conflict error, as it does on the `Statement` paths.
	 *
	 * `workLimit` bounds each statement together with its commit, whose checks are work the
	 * statement caused.
	 */
	private async _execBatchAutocommit(batch: AST.Statement[], params?: SqlParameters, signal?: AbortSignal, workLimit?: number): Promise<void> {
		for (const statementAst of batch) {
			await this.underWorkLimit(workLimit, async () => {
				try {
					await this._executeSingleStatement(statementAst, params, signal);
					await this._finalizeImplicitTransaction(true);
				} catch (err) {
					await this._finalizeImplicitTransaction(false, err);
					throw err;
				}
			});
		}
	}

	/**
	 * Runs the whole batch as one explicit transaction, with no per-statement
	 * commit. Caller holds the execution mutex for the entire call — including the
	 * rollback — so no other caller's statement can run inside the transaction and
	 * none is ever rolled back by it. `workLimit` bounds each statement, and the commit
	 * separately, as if the SQL had spelled it.
	 */
	private async _execBatchAsTransaction(batch: AST.Statement[], params?: SqlParameters, signal?: AbortSignal, workLimit?: number): Promise<void> {
		if (this.transactionManager.isInTransaction()) {
			// Unconditional, including when the open transaction is one this same
			// caller began: the batch cannot tell whose it is, and must never commit
			// or roll back a transaction it does not own.
			throw new TransactionActiveError('Cannot run an atomic exec batch: a transaction is already active');
		}

		await this._beginTransaction('explicit');
		try {
			for (const statementAst of batch) {
				await this.underWorkLimit(workLimit, () => this._executeSingleStatement(statementAst, params, signal));
			}
			// An abort that landed during the last statement's tail must roll the
			// batch back, not commit it.
			throwIfAborted(signal);
			if (!this.transactionManager.isInTransaction()) {
				// Unreachable while assertNoTransactionControl refuses the statements that
				// could end the transaction; it exists so a future path that force-commits
				// mid-batch fails loudly instead of letting _commitTransaction() no-op and
				// report a success that was not atomic.
				throw new QuereusError('Atomic exec batch lost its transaction mid-flight', StatusCode.INTERNAL);
			}
			await this.underWorkLimit(workLimit, () => this._commitTransaction());
		} catch (err) {
			// Guarded: commitTransaction already rolls every connection back and clears
			// its own state when a deferred constraint or global assertion fails, so an
			// unguarded rollback here would be a second one.
			if (this.transactionManager.isInTransaction()) {
				try {
					await this._rollbackTransaction();
				} catch (rollbackErr) {
					// A failed rollback is the more urgent signal — some connection's state
					// is now unknown — so it propagates, carrying the original failure
					// rather than either being swallowed. The engine-side transaction
					// state is not in doubt: TransactionManager.rollbackTransaction resets
					// it in a `finally`, so the mutex is never released mid-transaction.
					if (rollbackErr instanceof Error && rollbackErr.cause === undefined) {
						rollbackErr.cause = err;
					}
					throw rollbackErr;
				}
			}
			throw err;
		}
	}

	/**
	 * Execute SQL without acquiring the mutex.
	 * Used by runtime code (e.g., APPLY SCHEMA) that needs to execute
	 * nested SQL statements while already holding the mutex.
	 * @internal
	 */
	async _execWithinTransaction(sql: string, params?: SqlParameters): Promise<void> {
		log('Executing nested SQL: %s', sql);
		await this._execAstWithinTransaction(this._parseSql(sql), params);
	}

	/**
	 * @internal
	 * Executes an already-parsed statement batch inside the caller's transaction —
	 * no mutex, no implicit transaction management, because we are already inside one.
	 * {@link _execWithinTransaction} is the text-taking front door onto this.
	 * `APPLY SCHEMA` calls it directly: its migration plan already holds the statement
	 * it rendered its DDL from, so re-lexing that text is pure overhead (see
	 * `generateMigrationPlan`).
	 */
	async _execAstWithinTransaction(batch: AST.Statement[], params?: SqlParameters): Promise<void> {
		if (batch.length === 0) return;
		await this._executeStatementBatch(batch, params);
	}

	/**
	 * Registers a virtual table module. Over a name in use it replaces the module: existing
	 * tables, prepared statements and materialized views go on with the new instance. A
	 * transaction that is open and has changed one of those tables can then only be rolled
	 * back. See docs/usage.md § Replacing a registered module.
	 * @param name The name of the module.
	 * @param module The module implementation.
	 * @param auxData Optional client data passed to create/connect.
	 */
	registerModule(name: string, module: AnyVirtualTableModule, auxData?: unknown): void {
		this.checkOpen();
		if (typeof name !== 'string' || !name) {
			throw new MisuseError('registerModule: name must be a non-empty string');
		}
		if (!module || typeof module !== 'object') {
			throw new MisuseError('registerModule: module must be an object');
		}
		if (typeof module.create !== 'function') {
			throw new MisuseError('registerModule: module.create must be a function');
		}
		if (typeof module.connect !== 'function') {
			throw new MisuseError('registerModule: module.connect must be a function');
		}
		if (typeof module.destroy !== 'function') {
			throw new MisuseError('registerModule: module.destroy must be a function');
		}
		const previous = this.schemaManager.registerModule(name, module, auxData);
		// Before anything can look a connection up: a table of the new instance that adopted
		// one of the old instance's would write rows nothing commits.
		if (previous && previous.module !== module) this.retireConnectionsOfModule(name);

		// Check if the module has a getEventEmitter method and hook it up
		this.hookModuleEvents(name, module);

		// Hand the module this Database before any table hook can fire, so a module that
		// must observe schema changes from the very first statement (a persistent-storage
		// module persisting views, which never route through a table hook) can subscribe
		// now. Deliberately LAST, and deliberately not guarded: a throw propagates to the
		// caller, but the module is already registered and its events already hooked, so
		// this is not an abort seam — see `VirtualTableModule.onRegister`. The announcement
		// follows it, because its listeners ask the new instance for plans.
		try {
			module.onRegister?.(this, name);
		} finally {
			this.schemaManager.getChangeNotifier().notifyChange({
				type: 'module_added',
				schemaName: '',
				objectName: name.toLowerCase(),
				replaced: previous !== undefined && (previous.module !== module || previous.auxData !== auxData),
			});
		}
	}

	/**
	 * Takes the connections of a replaced instance's tables out of the registry and hands
	 * them to the transaction manager, which ends those that are open. A connection carries
	 * no module, only a table name, so it is matched by that: the qualified name, the bare
	 * one unless a table of another module has it too, or the qualified name the table had
	 * before a rename in the open transaction, which some modules' connections keep.
	 */
	private retireConnectionsOfModule(moduleName: string): void {
		const served = new Set(this.schemaManager.tablesOfModule(moduleName));
		const servedElsewhere = new Set<string>();
		for (const schema of this.schemaManager._getAllSchemas()) {
			for (const table of schema.getAllTables()) {
				if (!served.has(table)) servedElsewhere.add(table.name.toLowerCase());
			}
		}

		const tablesByConnectionName = new Map<string, string[]>();
		for (const table of served) {
			const bareName = table.name.toLowerCase();
			const tableKeys = this.transactionManager.changeLogKeysOf(`${table.schemaName}.${table.name}`.toLowerCase());
			const connectionNames = tableKeys.filter(key => {
				const holder = this.findTableByKey(key);
				return !holder || served.has(holder);
			});
			if (!servedElsewhere.has(bareName)) connectionNames.push(bareName);
			for (const connectionName of connectionNames) {
				tablesByConnectionName.set(connectionName, [...tablesByConnectionName.get(connectionName) ?? [], ...tableKeys]);
			}
		}

		const retired = new Map<VirtualTableConnection, readonly string[]>();
		for (const [id, connection] of this.activeConnections) {
			const tables = tablesByConnectionName.get(connection.tableName.toLowerCase());
			if (!tables) continue;
			this.activeConnections.delete(id);
			retired.set(connection, tables);
			log(`Removed connection ${id} for table ${connection.tableName}: module ${moduleName} was replaced`);
		}
		this.transactionManager.retireConnections(moduleName, retired, this._isExecuting());
	}

	/**
	 * Hook a module's event emitter to forward events to the database level, in place of
	 * the one of any instance registered under the name before.
	 * @internal
	 */
	private hookModuleEvents(name: string, module: AnyVirtualTableModule): void {
		const emitter = tryGetEventEmitter(module);
		if (emitter) {
			this.eventEmitter.hookModuleEmitter(name, emitter);
			log('Hooked event emitter for module: %s', name);
		} else {
			this.eventEmitter.unhookModuleEmitter(name);
		}
	}

	// ============================================================================
	// Database-Level Events
	// ============================================================================

	/**
	 * Subscribe to data change events from all modules.
	 *
	 * Events are emitted after successful transaction commit. During a transaction,
	 * events are batched and only delivered once the transaction commits successfully.
	 * On rollback, batched events are discarded.
	 *
	 * @param listener Callback invoked for each data change event
	 * @param options Optional subscription options (reserved for future filtering)
	 * @returns Unsubscribe function
	 *
	 * @example
	 * ```typescript
	 * const unsubscribe = db.onDataChange((event) => {
	 *   console.log(`${event.type} on ${event.tableName} (module: ${event.moduleName})`);
	 *   if (event.remote) {
	 *     console.log('Change came from remote source');
	 *   }
	 * });
	 *
	 * // Later, when no longer needed:
	 * unsubscribe();
	 * ```
	 */
	onDataChange(
		listener: (event: DatabaseDataChangeEvent) => void,
		options?: DataChangeSubscriptionOptions
	): () => void {
		this.checkOpen();
		return this.eventEmitter.onDataChange(listener, options);
	}

	/**
	 * Subscribe to schema change events from all modules.
	 *
	 * Schema events are emitted when tables, indexes, or columns are created,
	 * altered, or dropped. Events are delivered after the DDL operation completes.
	 *
	 * @param listener Callback invoked for each schema change event
	 * @param options Optional subscription options (reserved for future filtering)
	 * @returns Unsubscribe function
	 *
	 * @example
	 * ```typescript
	 * const unsubscribe = db.onSchemaChange((event) => {
	 *   console.log(`${event.type} ${event.objectType}: ${event.objectName}`);
	 *   if (event.ddl) {
	 *     console.log('DDL:', event.ddl);
	 *   }
	 * });
	 * ```
	 */
	onSchemaChange(
		listener: (event: DatabaseSchemaChangeEvent) => void,
		options?: SchemaChangeSubscriptionOptions
	): () => void {
		this.checkOpen();
		return this.eventEmitter.onSchemaChange(listener, options);
	}

	/**
	 * Check if there are any `onDataChange` listeners registered. A listener on
	 * `onTransactionCommit` also receives data events but is not counted here; use
	 * {@link needsDataEvents} to decide whether to build events.
	 */
	hasDataListeners(): boolean {
		return this.eventEmitter.hasDataListeners();
	}

	/**
	 * Check if there are any schema change listeners registered.
	 */
	hasSchemaListeners(): boolean {
		return this.eventEmitter.hasSchemaListeners();
	}

	/**
	 * Whether anyone will receive data-change events at this moment — true when any
	 * `onDataChange` or `onTransactionCommit` listener is registered, false inside an
	 * engine-internal suppression scope. A module with its own event emitter can use
	 * this to skip building events; the DML executor's auto-event gate consults it too.
	 *
	 * The answer is sampled when asked, so do not keep it for a whole transaction.
	 * Listeners subscribed directly to a module's own emitter are not counted. Never
	 * throws, so a module may ask during `close()`; the answer is false once `close()` finishes.
	 *
	 * See docs/module-events.md § For Modules with Native Events.
	 */
	needsDataEvents(): boolean {
		return this.eventEmitter.needsDataEvents();
	}

	/**
	 * @internal Whether the engine must generate/collect schema-change events —
	 * true when any `onSchemaChange`, `onTransactionCommit` OR
	 * `onBeforeTransactionCommit` listener is registered. Companion to {@link needsDataEvents}; consulted by the schema
	 * manager's auto-event gate.
	 */
	_needsSchemaEvents(): boolean {
		return this.eventEmitter.needsSchemaEvents();
	}

	/**
	 * Subscribe to materialized-view key-coarsening **collision** events — the
	 * operational complement to the create-time key-coarsening warning. A
	 * {@link MaintenanceCollisionEvent} fires whenever row-time maintenance
	 * LWW-merges two distinct source-key tuples under one coarsened backing key K′
	 * (`docs/materialized-views.md` § Coarsened backing keys). Events share the
	 * transaction-batching discipline of the data/schema channels — delivered after
	 * the commit that realized the merge, dropped on rollback.
	 *
	 * @param listener Callback invoked for each committed collision
	 * @returns Unsubscribe function
	 *
	 * @example
	 * ```typescript
	 * const off = db.onMaintenanceCollision((e) => {
	 *   console.warn(`coarsening collision on ${e.schemaName}.${e.tableName} ` +
	 *     `at key ${JSON.stringify(e.key)} (columns: ${e.weakenedColumns.join(', ')})`);
	 * });
	 * ```
	 */
	onMaintenanceCollision(listener: (event: MaintenanceCollisionEvent) => void): () => void {
		this.checkOpen();
		return this.eventEmitter.onMaintenanceCollision(listener);
	}

	/**
	 * Read-only snapshot of the cumulative committed key-coarsening collision
	 * counter, keyed by lowercased qualified `schema.table` of the maintained
	 * table. Reflects only collisions that committed (consistent with event
	 * delivery) and is maintained whether or not a listener was ever subscribed.
	 */
	getMaterializedViewCollisionStats(): ReadonlyMap<string, number> {
		this.checkOpen();
		return this.eventEmitter.getMaterializedViewCollisionStats();
	}

	/**
	 * Subscribe to grouped per-transaction commit batches — the authoritative
	 * "one logical transaction = one group" boundary. A
	 * {@link TransactionCommitBatch} fires **once** per committed transaction,
	 * carrying every data and schema event of that transaction across **all**
	 * tables, in flush order. Unlike the per-event {@link onDataChange} /
	 * {@link onSchemaChange} channels (which this does not replace — it is purely
	 * additive), a single subscription receives the whole transaction as one unit,
	 * which is what a consumer grouping changes by transaction (e.g. assigning one
	 * HLC per transaction) needs. Dropped on rollback; never fires for a
	 * transaction that produced no data/schema events.
	 *
	 * @param listener Callback invoked once per committed transaction
	 * @returns Unsubscribe function
	 *
	 * @example
	 * ```typescript
	 * const off = db.onTransactionCommit((batch) => {
	 *   // All changes of one transaction, across all tables, in order.
	 *   const local = batch.dataEvents.filter((e) => !e.remote);
	 *   console.log(`committed ${local.length} local row changes, ` +
	 *     `${batch.schemaEvents.length} schema changes`);
	 * });
	 * ```
	 */
	onTransactionCommit(listener: (batch: TransactionCommitBatch) => void): () => void {
		this.checkOpen();
		return this.eventEmitter.onTransactionCommit(listener);
	}

	/**
	 * Subscribe to transactions about to commit, to write something durable first or to
	 * refuse the commit. The listener runs after the assertions and deferred constraints
	 * have passed and before the first storage module commits, and the commit waits for it.
	 * A listener that throws fails the commit, and the transaction rolls back.
	 *
	 * It receives the primary keys of the changed rows and the schema events. A function it
	 * returns is called with the outcome: `true` once the transaction has committed and
	 * its events have been delivered, `false` when it failed. After `false`, part of the
	 * transaction may still be stored if it spans several storage modules.
	 *
	 * Not called on a rollback, or for a transaction that changed nothing. The listener runs
	 * inside the commit, so it must not run statements on this database: they would wait
	 * for the commit that waits for them.
	 *
	 * @param listener Callback invoked before each commit
	 * @returns Unsubscribe function
	 *
	 * @example
	 * ```typescript
	 * const off = db.onBeforeTransactionCommit(async ({ changedRows }) => {
	 *   const id = await journal.append(changedRows);
	 *   return (committed) => { if (committed) void journal.remove(id); };
	 * });
	 * ```
	 */
	onBeforeTransactionCommit(listener: BeforeTransactionCommitListener): () => void {
		this.checkOpen();
		return this.eventEmitter.onBeforeTransactionCommit(listener);
	}

	/**
	 * Get the internal event emitter for advanced use cases.
	 * @internal
	 */
	_getEventEmitter(): DatabaseEventEmitter {
		return this.eventEmitter;
	}

	/**
	 * Begins a transaction.
	 *
	 * The already-active check runs INSIDE the execution mutex, because
	 * `isInTransaction()` is also true while another caller's autocommit statement
	 * is mid-flight (every write opens an implicit transaction for its duration).
	 * Checked outside, this call would refuse a database that is about to be free;
	 * checked inside, it queues behind that statement and succeeds. The same
	 * reasoning applies to {@link commit} and {@link rollback}.
	 *
	 * Routes straight to the internal transaction methods rather than
	 * `exec("BEGIN TRANSACTION")`: the emitter in `runtime/emit/transaction.ts`
	 * makes exactly these calls and nothing else, so this is equivalent and skips
	 * parsing, planning, optimizing and emitting a three-word statement.
	 *
	 * NOTE: bypassing the planner also bypasses per-statement instrumentation —
	 * these three methods emit no instruction trace and no `runtime_stats` row,
	 * where SQL `begin`/`commit`/`rollback` still do. Nothing consumes that today;
	 * if a tracing consumer ever needs the JS API to appear in a trace, route these
	 * back through `_executeSingleStatement` on a pre-parsed AST rather than
	 * re-parsing text.
	 *
	 * @throws TransactionActiveError if a transaction is already active once the
	 *   mutex is granted.
	 */
	async beginTransaction(): Promise<void> {
		this.checkOpen();
		await this._withMutex(async () => {
			if (this.transactionManager.isInTransaction()) {
				throw new TransactionActiveError();
			}
			await this._beginTransaction('explicit');
		});
	}

	/**
	 * Commits the current transaction. See {@link beginTransaction} for why the
	 * state check runs under the mutex.
	 */
	async commit(): Promise<void> {
		this.checkOpen();
		await this._withMutex(async () => {
			if (!this.transactionManager.isInTransaction()) {
				throw new QuereusError("No transaction active", StatusCode.ERROR);
			}
			await this._commitTransaction();
		});
	}

	/**
	 * Rolls back the current transaction. See {@link beginTransaction} for why the
	 * state check runs under the mutex.
	 */
	async rollback(): Promise<void> {
		this.checkOpen();
		await this._withMutex(async () => {
			if (!this.transactionManager.isInTransaction()) {
				throw new QuereusError("No transaction active", StatusCode.ERROR);
			}
			await this._rollbackTransaction();
		});
	}

	/**
	 * Runs `work` while no transaction is open and no statement can run. A transaction that is
	 * open now commits or rolls back first; then the execution mutex is held until `work`
	 * settles.
	 *
	 * For a host that writes a module's committed storage itself. Made between two statements
	 * of a transaction, such a write is lost when the transaction commits rows it built before
	 * the write. To report the written rows as well, use {@link ingestExternalRowWrite} with
	 * its `outsideTransaction` option.
	 *
	 * This does not open a transaction. `work` must not call the engine (`exec`, `eval`, an
	 * ingestion call): the call would wait for the mutex that `work` holds. And code that has
	 * a transaction open must not await this before ending it: each would wait for the other.
	 *
	 * @throws MisuseError `Database is closed`, also when the database closes during the wait.
	 */
	async runOutsideTransaction<T>(work: () => Promise<T>): Promise<T> {
		this.checkOpen();
		return await this._holdingMutex(work, true);
	}

	/**
	 * Closes the database connection and releases resources, once the work running on it
	 * has stopped. A running statement stops at its next row (an interrupted implicit
	 * transaction rolls back) and an open row iterator then rejects with `Database is
	 * closed`; work that finishes before reaching a row completes, commit included.
	 * Teardown runs after all of it, holding the execution mutex. Later calls return the
	 * first call's promise.
	 *
	 * Code that runs inside a statement (a module hook, a user-defined function) must call
	 * `void db.close()`: awaiting it there would wait for itself. A watch handler may await
	 * it, since a statement releases the mutex before it waits for its handlers.
	 * @returns A promise resolving on completion. It rejects if a schema change could not be
	 *   saved; the database is closed all the same.
	 */
	close(): Promise<void> {
		this.closing ??= this.closeAfterRunningWork();
		return this.closing;
	}

	/**
	 * Everything before the first `await` runs inside the {@link close} call itself, so a
	 * statement that calls close() from within fails at its next check.
	 */
	private async closeAfterRunningWork(): Promise<void> {
		log("Closing database...");
		this.isOpen = false;
		this.closeController.abort(new MisuseError('Database is closed'));
		this.transactionManager.stopWaitingForEnd();
		// Arrays are copied first because unwinding removes an iteration from its set. A
		// serialized iteration is not awaited: the mutex wait below covers its unwinding,
		// and its own promise also waits for the watch handlers of its hold, one of which
		// may be awaiting this close.
		for (const iteration of Array.from(this.serializedIterations)) void iteration.interrupt();
		await Promise.all(Array.from(this.committedReads, read => read.interrupt()));
		// Queues behind every holder and waiter; a waiter sees the closed database once it
		// gets the mutex and leaves at once (see _acquireExecMutex).
		const releaseMutex = await this.takeExecMutex();
		try {
			await this.tearDown();
		} finally {
			await releaseMutex();
		}
		log("Database closed.");
	}

	private async tearDown(): Promise<void> {
		try {
			// Whatever the flag says: a commit or a rehydrate can queue a write without an event.
			await this.whenSchemaChangesSaved();
		} finally {
			await this.releaseResources();
		}
	}

	private async releaseResources(): Promise<void> {
		// Disconnect all active connections first
		await this.disconnectAllConnections();

		// Drain the internal FK/DDL statement pool (finalizes its cached statements,
		// which also deregisters them from `this.statements` below — double-finalize
		// is a no-op, so the subsequent sweep is harmless).
		await this._internalStatementCache.clear();

		// Finalize all prepared statements
		const finalizePromises = Array.from(this.statements).map(stmt => stmt.finalize());
		await Promise.allSettled(finalizePromises); // Wait even if some fail
		this.statements.clear();

		// Clean up assertion evaluator (unsubscribe schema change listener, clear plan cache)
		this.assertionEvaluator.dispose();

		// Clean up watcher manager (dispose all subscriptions + schema listener)
		this.watcherManager.dispose();

		// Clean up materialized-view manager (unsubscribe schema listener)
		this.materializedViewManager.dispose();

		// Clean up auto-analyze bookkeeping (unsubscribe schema listener, clear counters)
		this.autoAnalyzeManager.dispose();

		// Drop observed row counts (unsubscribe schema listener)
		this.cardinalityFeedbackManager.dispose();

		// Clear schemas, ensuring VTabs are potentially disconnected
		// This will also call destroy on VTabs via SchemaManager.clearAll -> schema.clearTables -> schemaManager.dropTable
		this.schemaManager.clearAll();

		// Clean up event emitter
		this.eventEmitter.removeAllListeners();
	}

	/** @internal Called by Statement when it's finalized */
	_statementFinalized(stmt: Statement): void {
		this.statements.delete(stmt);
	}

	/**
	 * Checks if the database connection is in autocommit mode.
	 */
	getAutocommit(): boolean {
		this.checkOpen();
		return this.transactionManager.getAutocommit();
	}

	/**
	 * Programmatically defines or replaces a table in the 'main' schema.
	 * This is an alternative/supplement to using `CREATE TABLE`.
	 * @param definition The schema definition for the table. Its generated-column
	 *   evaluation order (`generatedColumnDependencies` / `generatedColumnTopoOrder`) is
	 *   derived here from its columns; any value the caller supplies is replaced.
	 */
	defineTable(definition: TableSchema): void {
		this.checkOpen();
		if (definition.schemaName !== 'main') {
			throw new MisuseError("Programmatic definition only supported for 'main' schema currently");
		}

		this.schemaManager.getMainSchema().addTable(withEngineGeneratedColumnGraph(this, definition));
	}

	/** Wraps function registration with consistent error logging and re-throw. */
	private registerFunctionWithErrorHandling(
		funcType: string,
		funcName: string,
		numArgs: number,
		register: () => void
	): void {
		try {
			register();
		} catch (e) {
			errorLog(`Failed to register ${funcType} function ${funcName}/${numArgs}: %O`, e);
			if (e instanceof QuereusError) throw e;
			throw new QuereusError(
				`Failed to register ${funcType} function ${funcName}/${numArgs}: ${e instanceof Error ? e.message : String(e)}`,
				StatusCode.ERROR,
				e instanceof Error ? e : undefined
			);
		}
	}

	/**
	 * Registers a user-defined scalar function.
	 *
	 * @param name The name of the SQL function.
	 * @param options Configuration: { numArgs: number, deterministic?: boolean, replicable?: boolean,
	 *   version?: string, fresh?: boolean, flags?: number }.
	 *   `fresh: true` declares every call unique with at least 128 bits of entropy (see
	 *   `FunctionFlags.FRESH`); combining it with `deterministic: true` throws a MisuseError.
	 *   `version` names the function's current semantics, so a maintained table calling it can
	 *   keep its stored rows across sessions; see `BaseFunctionSchema.version`.
	 * @param func The JavaScript function implementation.
	 */
	createScalarFunction(
		name: string,
		options: {
			numArgs: number;
			deterministic?: boolean;
			replicable?: boolean;
			version?: string;
			fresh?: boolean;
			flags?: number;
			hidden?: boolean;
		},
		func: (...args: SqlValue[]) => SqlValue
	): void {
		this.checkOpen();

		const baseFlags = (options.deterministic ? FunctionFlags.DETERMINISTIC : 0) | FunctionFlags.UTF8;
		const flags = options.flags ?? baseFlags;

		const schema = createScalarFunction(
			{
				name, numArgs: options.numArgs, flags, deterministic: options.deterministic, fresh: options.fresh,
				replicable: options.replicable, version: options.version, hidden: options.hidden,
			},
			func
		);

		this.registerFunctionWithErrorHandling('scalar', name, options.numArgs, () => {
			this.schemaManager.getMainSchema().addFunction(schema);
		});
	}

	/**
	 * Registers a user-defined aggregate function.
	 *
	 * @param name The name of the SQL function.
	 * @param options Configuration: { numArgs: number, flags?: number, replicable?: boolean,
	 *   version?: string, initialState?: unknown }. Without `flags` the aggregate is registered
	 *   without `FunctionFlags.DETERMINISTIC`, which leaves a maintained table calling it without
	 *   a derivation stamp; `version` is described on `BaseFunctionSchema.version`.
	 * @param stepFunc The function called for each row (accumulator, ...args) => newAccumulator.
	 * @param finalFunc The function called at the end (accumulator) => finalResult.
	 */
	createAggregateFunction(
		name: string,
		options: {
			numArgs: number;
			flags?: number;
			replicable?: boolean;
			version?: string;
			initialState?: unknown;
		},
		stepFunc: (acc: unknown, ...args: SqlValue[]) => unknown,
		finalFunc: (acc: unknown) => SqlValue
	): void {
		this.checkOpen();

		const flags = options.flags ?? FunctionFlags.UTF8;

		const schema = createAggregateFunction(
			{ name, numArgs: options.numArgs, flags, replicable: options.replicable, version: options.version, initialValue: options.initialState },
			stepFunc,
			finalFunc
		);

		this.registerFunctionWithErrorHandling('aggregate', name, options.numArgs, () => {
			this.schemaManager.getMainSchema().addFunction(schema);
		});
	}

	/**
	 * Registers a function using a pre-defined FunctionSchema.
	 * This is the lower-level registration method, and the path every plugin takes
	 * (`registerPlugin` hands each entry's schema straight here).
	 *
	 * The schema's `returnType` is checked and normalized by
	 * {@link normalizeFunctionSchema} — an absent one means "unknown" and becomes a
	 * nullable scalar of ANY; a malformed one is rejected with a MisuseError rather
	 * than surfacing later as an internal error at planning time.
	 *
	 * @param schema The FunctionSchema object describing the function.
	 */
	registerFunction(schema: FunctionSchema): void {
		this.checkOpen();
		if (!schema || typeof schema !== 'object') {
			throw new MisuseError('registerFunction: schema must be an object');
		}
		if (typeof schema.name !== 'string' || !schema.name) {
			throw new MisuseError('registerFunction: schema.name must be a non-empty string');
		}
		if (!Number.isInteger(schema.numArgs) || schema.numArgs < -1) {
			throw new MisuseError('registerFunction: schema.numArgs must be an integer >= -1');
		}
		// Validate that appropriate implementation functions exist
		if ('stepFunction' in schema) {
			if (typeof schema.stepFunction !== 'function') {
				throw new MisuseError('registerFunction: aggregate schema.stepFunction must be a function');
			}
			if (!('finalizeFunction' in schema) || typeof schema.finalizeFunction !== 'function') {
				throw new MisuseError('registerFunction: aggregate schema.finalizeFunction must be a function');
			}
		} else if ('implementation' in schema) {
			if (typeof schema.implementation !== 'function') {
				throw new MisuseError('registerFunction: schema.implementation must be a function');
			}
		} else {
			throw new MisuseError('registerFunction: schema must have implementation (scalar/TVF) or stepFunction+finalizeFunction (aggregate)');
		}
		// Return-type contract last, so the checks above keep firing on the field they name.
		const normalized = normalizeFunctionSchema(schema);
		this.registerFunctionWithErrorHandling('user', normalized.name, normalized.numArgs, () => {
			this.schemaManager.getMainSchema().addFunction(normalized);
		});
	}

	/** Sets only the name of the default module. */
	setDefaultVtabName(name: string): void {
		this.checkOpen();
		this.schemaManager.setDefaultVTabModuleName(name);
	}

	/** Sets the default args directly. */
	setDefaultVtabArgs(args: Record<string, SqlValue>): void {
		this.checkOpen();
		this.schemaManager.setDefaultVTabArgs(args);
	}

	/** @internal Sets the default args by parsing a JSON string. Should be managed by SchemaManager now. */
	setDefaultVtabArgsFromJson(argsJsonString: string): void {
		this.checkOpen();
		this.schemaManager.setDefaultVTabArgsFromJson(argsJsonString);
	}

	/**
	 * Gets the default virtual table module name and arguments.
	 * @returns An object containing the module name and arguments.
	 */
	getDefaultVtabModule(): { name: string; args: Record<string, SqlValue> } {
		this.checkOpen();
		return this.schemaManager.getDefaultVTabModule();
	}

	/**
	 * Sets the default schema search path for resolving unqualified table names.
	 * This is a convenience method equivalent to setting the 'schema_path' option.
	 *
	 * @param paths Array of schema names to search in order
	 *
	 * @example
	 * ```typescript
	 * db.setSchemaPath(['main', 'extensions', 'plugins']);
	 * // Now unqualified tables search: main → extensions → plugins
	 * ```
	 */
	setSchemaPath(paths: string[]): void {
		this.checkOpen();
		const pathString = paths.join(',');
		this.options.setOption('schema_path', pathString);
	}

	/**
	 * Gets the current schema search path.
	 *
	 * @returns Array of schema names in search order
	 *
	 * @example
	 * ```typescript
	 * const path = db.getSchemaPath();
	 * console.log(path); // ['main', 'extensions', 'plugins']
	 * ```
	 */
	getSchemaPath(): string[] {
		this.checkOpen();
		return parseSchemaPath(this.options.getStringOption('schema_path')) ?? [];
	}

	/**
	 * Set database configuration options
	 * @param option The option name
	 * @param value The option value
	 */
	setOption(option: string, value: unknown): void {
		this.checkOpen();
		this.options.setOption(option, value);
	}

	/**
	 * Get database configuration option value
	 * @param option The option name
	 * @returns The option value
	 */
	getOption(option: string): unknown {
		this.checkOpen();
		return this.options.getOption(option);
	}

	/** Update optimizer tuning in place */
	private updateOptimizerTuning(tuning: OptimizerTuning): void {
		this.optimizer.updateTuning(tuning);
	}

	/**
	 * Registers a user-defined collation sequence. `NOCASE` and `RTRIM` may be replaced;
	 * `BINARY` may not (see {@link getCollationResolver}) and throws `MisuseError`.
	 * @param name The name of the collation sequence (case-insensitive).
	 * @param func The comparison function (a, b) => number (-1, 0, 1).
	 * @param optionsOrNormalizer Either a bare key normalizer (the legacy positional
	 *   form) or an options object `{ normalizer?, replicable?, orderPreserving?, version? }`:
	 *   - `normalizer` — a function whose output equality partitions strings into the
	 *     same equivalence classes as `func` (modulo total ordering). Required to make
	 *     this collation usable as the key for a compound index; ORDER BY / standalone
	 *     comparisons work without it.
	 *   - `replicable` — assert this collation is **bit-identical across peers,
	 *     platforms, and app versions** (not merely deterministic). Consulted only by
	 *     the materialized-view replicable-collation gate when a backing host declares
	 *     `requiresReplicableDerivations`. Defaults to `false` — the conservative
	 *     default for a custom collation (built-ins auto-qualify).
	 *   - `orderPreserving` — assert the normalizer preserves ORDER, not merely
	 *     equality: for all strings `x`, `y`,
	 *     `sign(func(x, y)) === sign(memcmp(utf8(normalizer(x)), utf8(normalizer(y))))`.
	 *     This is strictly stronger than the equality promise `normalizer` alone makes.
	 *     Persistent stores physically order rows by the normalized key bytes, so they
	 *     may only seek a byte range — or advertise byte order as collation order — for
	 *     a collation carrying this assertion; without it they fall back to a full scan
	 *     plus a comparator-accurate residual filter (correct, just slower). Defaults to
	 *     `false` — correctness over speed for a custom collation (built-ins auto-qualify).
	 *     See {@link _isCollationOrderPreserving}.
	 *   - `version` — assert the comparator's and normalizer's results stay the same while this
	 *     string is unchanged; change it whenever they change. Weaker than `replicable` (which
	 *     says they never change) and does not satisfy a replicating host's gate. A maintained
	 *     table whose body or key uses a custom collation carrying neither has no derivation
	 *     stamp, so a storage module recomputes its rows every session
	 *     (docs/mv-backing-host.md § Derivation stamp).
	 * @example
	 * // Example: Create a custom collation for phone numbers
	 * db.registerCollation('PHONENUMBER', (a, b) => {
	 *   const normalize = (phone) => phone.replace(/\D/g, '');
	 *   const numA = normalize(a);
	 *   const numB = normalize(b);
	 *   return numA < numB ? -1 : numA > numB ? 1 : 0;
	 * }, (s) => s.replace(/\D/g, ''));
	 *
	 * // A locale-independent custom collation a replicating backing can host:
	 * db.registerCollation('CODEPOINT', cmp, { replicable: true });
	 *
	 * // A normalizer whose byte order matches its comparator, so store range seeks stay:
	 * db.registerCollation('NOSPACE', cmp, { normalizer: s => s.replace(/ /g, ''), orderPreserving: true });
	 *
	 * // Then use it in SQL:
	 * // SELECT * FROM contacts ORDER BY phone COLLATE PHONENUMBER;
	 * // CREATE INDEX phone_idx ON contacts(phone COLLATE PHONENUMBER);
	 */
	// NOTE: registration is not retroactive. Comparators and key normalizers are
	// resolved once, at comparator-construction time (index build, plan emission), so a
	// collation registered — or re-registered with a different comparator/normalizer —
	// after a structure was built does not rebuild it. A statement emitted *after* the
	// re-registration does see the new one. Register collations before creating tables
	// and indexes that name them. If retroactive re-registration ever needs to be
	// supported, invalidate dependent indexes and cached plans here: the collation
	// dependency `EmissionContext` records only drives an existence check before
	// execution (`validateCapturedSchemaObjects`), which warns — it does not invalidate.
	//
	// NOTE: `orderPreserving` is stated against UTF-8 memcmp of the normalized forms, and the
	// built-ins hold it for every WELL-FORMED string. It is unachievable for unpaired
	// surrogates, which have no UTF-8 encoding at all (`TextEncoder` folds each to U+FFFD);
	// the persistent store therefore REFUSES to key them (`quereus-store`'s `encodeText`
	// raises), so no value a store-backed table can hold falls outside the assertion. Memory
	// tables still accept them, which is why comparators must stay total there. A custom
	// collation that compares with JS `<`/`>` orders by UTF-16 code unit and must NOT claim
	// the assertion; use {@link import('../util/comparison.js').compareCodePoints}.
	registerCollation(
		name: string,
		func: CollationFunction,
		optionsOrNormalizer?: ((s: string) => string) | RegisterCollationOptions,
	): void {
		this.checkOpen();
		if (typeof name !== 'string' || !name) {
			throw new MisuseError('registerCollation: name must be a non-empty string');
		}
		if (typeof func !== 'function') {
			throw new MisuseError('registerCollation: func must be a function');
		}
		// A function-typed third arg is the legacy normalizer-only path (existing call
		// sites unchanged, `replicable` and `orderPreserving` default to false); an object
		// reads its fields; any other non-undefined third arg is a misused legacy normalizer.
		let normalizer: ((s: string) => string) | undefined;
		let replicable = false;
		let orderPreserving = false;
		let version: string | undefined;
		if (typeof optionsOrNormalizer === 'function') {
			normalizer = optionsOrNormalizer;
		} else if (typeof optionsOrNormalizer === 'object' && optionsOrNormalizer !== null) {
			normalizer = optionsOrNormalizer.normalizer;
			replicable = optionsOrNormalizer.replicable === true;
			orderPreserving = optionsOrNormalizer.orderPreserving === true;
			version = optionsOrNormalizer.version;
		} else if (optionsOrNormalizer !== undefined) {
			throw new MisuseError('registerCollation: normalizer must be a function when supplied');
		}
		if (normalizer !== undefined && typeof normalizer !== 'function') {
			throw new MisuseError('registerCollation: normalizer must be a function when supplied');
		}
		const upperName = normalizeCollationName(name);
		if (upperName === 'BINARY') {
			// Resolvers fast-path BINARY to the built-in comparator, so an override could
			// never take effect uniformly — reject rather than silently half-apply it.
			throw new MisuseError('registerCollation: BINARY cannot be overridden');
		}
		if (this.collations.has(upperName)) {
			log('Overwriting existing collation: %s', upperName);
		}
		const entry: CollationEntry = { comparator: func };
		if (normalizer !== undefined) entry.normalizer = normalizer;
		if (replicable) entry.replicable = true;
		if (orderPreserving) entry.orderPreserving = true;
		if (version !== undefined) entry.version = version;
		this.collations.set(upperName, entry);
		log('Registered collation: %s%s%s%s', upperName,
			normalizer !== undefined ? ' (with normalizer)' : '',
			replicable ? ' (replicable)' : '',
			orderPreserving ? ' (order-preserving)' : '');
	}

	/**
	 * True iff `name` names a collation this connection can resolve — a built-in
	 * (BINARY/NOCASE/RTRIM) or one registered via {@link registerCollation}. The
	 * DDL-time counterpart of {@link getCollationResolver} that returns a boolean
	 * instead of throwing; used to gate an explicit column COLLATE against the
	 * connection's registry (see `validateCollationForType`). Names are normalized
	 * (trim + uppercase) here and in {@link _getCollation}, so whitespace / case
	 * variants resolve identically.
	 */
	isCollationRegistered(name: string): boolean {
		return normalizeCollationName(name) === 'BINARY' || this._getCollation(name) !== undefined;
	}

	/**
	 * Registers a custom logical type.
	 *
	 * The type registry is process-wide: the type becomes visible to every `Database` in
	 * this JavaScript realm, and registering a name again replaces the earlier definition
	 * for all of them (logged as a warning). A declared name with parameters (`measure(3)`)
	 * resolves to the registered base name.
	 * @param name The name of the type (case-insensitive).
	 * @param definition The LogicalType implementation.
	 * @example
	 * // Example: Create a custom UUID type
	 * db.registerType('UUID', {
	 *   name: 'UUID',
	 *   physicalType: PhysicalType.TEXT,
	 *   validate: (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
	 *   parse: (v) => typeof v === 'string' ? v.toLowerCase() : v,
	 * });
	 *
	 * // Then use it in SQL:
	 * // CREATE TABLE users (id UUID PRIMARY KEY, name TEXT);
	 */
	registerType(name: string, definition: LogicalType): void {
		this.checkOpen();
		if (typeof name !== 'string' || !name) {
			throw new MisuseError('registerType: name must be a non-empty string');
		}
		if (!definition || typeof definition !== 'object') {
			throw new MisuseError('registerType: definition must be an object');
		}
		if (typeof definition.name !== 'string' || !definition.name) {
			throw new MisuseError('registerType: definition.name must be a non-empty string');
		}
		// Validate physicalType is a valid enum value (0-5)
		if (typeof definition.physicalType !== 'number' || !Number.isInteger(definition.physicalType) || definition.physicalType < 0 || definition.physicalType > 5) {
			throw new MisuseError('registerType: definition.physicalType must be a valid PhysicalType enum value (0-5)');
		}
		if (definition.name.toLowerCase() !== name.toLowerCase()) {
			throw new QuereusError(
				`Type name mismatch: registerType('${name}', ...) does not match definition.name '${definition.name}'`,
				StatusCode.ERROR
			);
		}
		try {
			registerTypeInRegistry(definition);
		} catch (e) {
			errorLog('Failed to register type %s: %O', name, e);
			if (e instanceof QuereusError) throw e;
			throw new QuereusError(
				`Failed to register type '${name}': ${e instanceof Error ? e.message : String(e)}`,
				StatusCode.ERROR,
				e instanceof Error ? e : undefined
			);
		}
		log('Registered type: %s', name);
	}

	/**
	 * Sets the instruction tracer for this database.
	 * The tracer will be used for all statement executions.
	 * @param tracer The instruction tracer to use, or null to disable tracing.
	 */
	setInstructionTracer(tracer: InstructionTracer | undefined): void {
		this.instructionTracer = tracer;
		log('Instruction tracer %s', tracer ? 'enabled' : 'disabled');
	}

	/**
	 * Gets the current instruction tracer for this database.
	 * @returns The instruction tracer, or undefined if none is set.
	 */
	getInstructionTracer(): InstructionTracer | undefined {
		return this.instructionTracer;
	}

	/**
	 * The canonical way to turn a collation name into a comparison function for this
	 * database. Every comparator-construction site should route through this rather
	 * than the deprecated process-global registry in `util/comparison.ts`, so a
	 * collation registered with {@link registerCollation} is actually honored.
	 *
	 * The returned resolver:
	 * - has stable identity across calls (bound once) and reads the live per-database
	 *   registry, so a collation registered *after* the resolver was handed out is
	 *   visible to later calls;
	 * - resolves names case-insensitively (and tolerates surrounding whitespace);
	 * - **throws** `QuereusError` (`no such collation sequence: X`) on an unknown name.
	 *   An unresolvable collation is never downgraded to BINARY: byte-order results
	 *   would be silently wrong for ORDER BY, UNIQUE, and index seeks alike;
	 * - fast-paths the exact name `BINARY`. `BINARY` cannot be overridden — this is
	 *   the fast path's correctness precondition, enforced by {@link registerCollation}
	 *   rejecting it. Any other built-in — including `NOCASE` and `RTRIM` — can be
	 *   overridden per database.
	 *
	 * It performs no `checkOpen()` check: it runs on hot comparator-construction paths,
	 * and reading the registry of a closed database is harmless.
	 */
	getCollationResolver(): CollationResolver {
		if (this.collationResolver === undefined) {
			this.collationResolver = (collationName: string): CollationFunction => {
				if (collationName === 'BINARY') return BINARY_COLLATION;
				const func = this._getCollation(collationName);
				if (!func) {
					throw new QuereusError(`no such collation sequence: ${collationName}`, StatusCode.ERROR);
				}
				return func;
			};
		}
		return this.collationResolver;
	}

	/**
	 * The canonical way to turn a collation name into a **key normalizer** for this
	 * database — the hash-keyed counterpart of {@link getCollationResolver}. Every
	 * operator that buckets rows by a text key (GROUP BY, window PARTITION BY, bloom /
	 * hash join keys, AS OF partitioning) must resolve through this, so that grouping
	 * and comparison agree on which rows are equal.
	 *
	 * Same contract as {@link getCollationResolver}: stable identity, reads the live
	 * registry, no `checkOpen()`, and **no silent fallback**.
	 *
	 * - `undefined` or the exact name `BINARY` → the identity normalizer. `BINARY`
	 *   cannot be overridden ({@link registerCollation} rejects it), which is this fast
	 *   path's correctness precondition.
	 * - A registered collation carrying a normalizer → that normalizer.
	 * - A registered collation with **no** normalizer → throws. A comparator-only
	 *   collation can order rows but cannot bucket them; guessing a normalizer would
	 *   split or merge groups the comparator disagrees with.
	 * - An unregistered name → throws `no such collation sequence: X`.
	 */
	getKeyNormalizerResolver(): KeyNormalizerResolver {
		if (this.keyNormalizerResolver === undefined) {
			this.keyNormalizerResolver = (collationName: string | undefined): KeyNormalizer => {
				if (!collationName || collationName === 'BINARY') return BUILTIN_NORMALIZERS.BINARY;
				const normalizer = this._getCollationNormalizer(collationName);
				if (normalizer) return normalizer;
				if (!this._getCollation(collationName)) {
					throw new QuereusError(`no such collation sequence: ${collationName}`, StatusCode.ERROR);
				}
				throw new QuereusError(
					`collation ${collationName} has no key normalizer; grouping and hash-join keys require one — pass { normalizer } to registerCollation`,
					StatusCode.ERROR
				);
			};
		}
		return this.keyNormalizerResolver;
	}

	/** @internal Gets a registered collation function */
	_getCollation(name: string): CollationFunction | undefined {
		return this.collations.get(normalizeCollationName(name))?.comparator;
	}

	/** @internal Gets the registered key normalizer for a collation. Returns `undefined`
	 *  both for an unregistered name and for a comparator-only collation — the two are
	 *  distinguished, and turned into errors, by {@link getKeyNormalizerResolver}.
	 *
	 *  There is deliberately no built-in fallback: an embedder that re-registers `NOCASE`
	 *  with a custom comparator and no normalizer must get a loud error, not the built-in
	 *  lowercase normalizer, which would partition strings differently from their
	 *  comparator. The built-ins are seeded *with* their normalizers in
	 *  `registerDefaultCollations()`, so a fresh database loses nothing. */
	_getCollationNormalizer(name: string): KeyNormalizer | undefined {
		return this.collations.get(normalizeCollationName(name))?.normalizer;
	}

	/** @internal True iff the named collation is asserted REPLICABLE — bit-identical
	 *  across peers/platforms/app-versions. Built-ins are stamped `replicable` at
	 *  registration; a custom collation opts in with `replicable: true`. An unknown
	 *  collation returns `false` defensively (an unknown collation in a derivation
	 *  body errors earlier at create). Consumed only by the materialized-view
	 *  replicable-collation gate when the backing host declares
	 *  `requiresReplicableDerivations`. */
	_isCollationReplicable(name: string): boolean {
		return this.collations.get(normalizeCollationName(name))?.replicable === true;
	}

	/** @internal The `version` the named collation was registered with, or `undefined` when it
	 *  carries none or is not registered. Read by the derivation stamp
	 *  (`schema/derivation-stamp.ts`). */
	_collationVersion(name: string): string | undefined {
		return this.collations.get(normalizeCollationName(name))?.version;
	}

	/** @internal True iff the named collation is still the built-in this database registered
	 *  (BINARY, NOCASE, RTRIM) — not an application collation registered over a built-in name.
	 *  Identity-based, like {@link _isBuiltinFunction}. Read by the derivation stamp, whose
	 *  built-in semantics edition covers only the engine's own collations. */
	_isBuiltinCollation(name: string): boolean {
		const entry = this.collations.get(normalizeCollationName(name));
		return entry !== undefined && this.builtinCollationEntries.has(entry);
	}

	/** @internal True iff the named collation is asserted ORDER-PRESERVING: for all strings
	 *  `x`, `y`, `sign(comparator(x, y))` equals
	 *  `sign(memcmp(utf8(normalizer(x)), utf8(normalizer(y))))`. Strictly stronger than the
	 *  equality-partition promise a bare normalizer makes — a normalizer may agree with the
	 *  comparator on equality while disagreeing on order.
	 *
	 *  Built-ins are stamped `orderPreserving` at registration; a custom collation opts in
	 *  with `orderPreserving: true`. An unregistered name, or a comparator-only collation
	 *  (no normalizer, hence no key bytes at all), returns `false` defensively.
	 *
	 *  Consumed by persistent stores, which physically order rows by normalized key bytes:
	 *  a byte-range seek, or an advertisement that byte order *is* collation order, is sound
	 *  only under this assertion. Without it the store full-scans and lets its
	 *  comparator-accurate residual filter decide — slower, never wrong. */
	_isCollationOrderPreserving(name: string): boolean {
		const entry = this.collations.get(normalizeCollationName(name));
		// The assertion is *about* the normalizer, so it is vacuous without one; a
		// comparator-only collation cannot key a persisted structure anyway (the store
		// rejects it at DDL time), and answering `true` here would be a trap.
		return entry?.orderPreserving === true && entry.normalizer !== undefined;
	}

	public _queueDeferredConstraintRow(baseTable: string, constraintName: string, row: Row, descriptor: RowDescriptor, evaluator: (ctx: RuntimeContext) => OutputValue, options?: DeferredConstraintOptions): void {
		this.deferredConstraints.enqueue(baseTable, constraintName, row, descriptor, evaluator, options);
	}

	/** @internal Check if we're in a coordinated commit (allows sibling layer validation) */
	public _inCoordinatedCommit(): boolean {
		return this.transactionManager.isInCoordinatedCommit();
	}

	/** @internal See `TransactionManager.noteTableRename`. */
	public _noteTableRename(schemaName: string, oldName: string, newName: string): void {
		this.transactionManager.noteTableRename(schemaName, oldName, newName);
	}

	/** Public API used by DML emitters to record changes. The full row plus
	 *  PK column indices are passed so the change capture can project the
	 *  columns that any active DeltaExecutor subscription has registered
	 *  demand for. `remote` is set by the external-row ingestion seam only. */
	public _recordInsert(baseTable: string, newRow: Row, pkIndices: readonly number[], remote = false): void {
		this.transactionManager.recordInsert(baseTable, newRow, pkIndices, remote);
	}

	public _recordDelete(baseTable: string, oldRow: Row, pkIndices: readonly number[], remote = false): void {
		this.transactionManager.recordDelete(baseTable, oldRow, pkIndices, remote);
	}

	public _recordUpdate(baseTable: string, oldRow: Row, newRow: Row, pkIndices: readonly number[], remote = false): void {
		this.transactionManager.recordUpdate(baseTable, oldRow, newRow, pkIndices, remote);
	}

	/**
	 * Create a named savepoint on the TransactionManager stack, returning
	 * its depth index. Does NOT broadcast to active connections — call sites
	 * driving real SAVEPOINT semantics (or statement/row-level placeholders)
	 * must use `_createSavepointBroadcast` instead, or per-connection
	 * savepoint stacks will silently desync.
	 */
	public _createSavepoint(name: string): number {
		return this.transactionManager.createSavepoint(name);
	}

	/**
	 * Release a named savepoint on the TransactionManager stack (merges layers
	 * down to target), returns target depth. See `_createSavepoint` —
	 * prefer `_releaseSavepointBroadcast` for any real SAVEPOINT semantics.
	 */
	public _releaseSavepoint(name: string): number {
		return this.transactionManager.releaseSavepoint(name);
	}

	/**
	 * Rollback to a named savepoint on the TransactionManager stack (discards
	 * layers down to target). See `_createSavepoint` — prefer
	 * `_rollbackToSavepointBroadcast` for any real SAVEPOINT semantics.
	 */
	public _rollbackToSavepoint(name: string): number {
		return this.transactionManager.rollbackToSavepoint(name);
	}

	/**
	 * Create a named savepoint AND broadcast it to every active connection so
	 * per-connection savepoint stacks stay in lockstep with the
	 * TransactionManager's stack. Returns the depth index.
	 *
	 * Prefer this over the bare `_createSavepoint` for any real SAVEPOINT (or
	 * statement/row-level placeholder) — `_createSavepoint` alone only
	 * advances the TxnMgr stack and silently desyncs per-connection stacks,
	 * a class of bug that has bitten multiple call sites historically.
	 * @internal
	 */
	public async _createSavepointBroadcast(name: string): Promise<number> {
		const depth = this.transactionManager.createSavepoint(name);
		await this.broadcastToConnections(connection => connection.createSavepoint(depth));
		return depth;
	}

	/**
	 * Release a named savepoint AND broadcast the release to every active
	 * connection. See `_createSavepointBroadcast` for the rationale.
	 *
	 * A release of several savepoints that throws on the way has still released the upper
	 * ones, so the connections are told the depth that was reached, not the one asked for.
	 * @internal
	 */
	public async _releaseSavepointBroadcast(name: string): Promise<number> {
		const depthBefore = this.transactionManager.getActiveSavepointDepth();
		try {
			return this.transactionManager.releaseSavepoint(name);
		} finally {
			const depth = this.transactionManager.getActiveSavepointDepth();
			if (depth < depthBefore) {
				await this.broadcastToConnections(connection => connection.releaseSavepoint(depth));
			}
		}
	}

	/**
	 * Roll back to a named savepoint AND broadcast the rollback to every
	 * active connection. See `_createSavepointBroadcast` for the rationale.
	 * @internal
	 */
	public async _rollbackToSavepointBroadcast(name: string): Promise<number> {
		const depth = this.transactionManager.rollbackToSavepoint(name);
		await this.broadcastToConnections(connection => connection.rollbackToSavepoint(depth));
		return depth;
	}

	/**
	 * Makes one savepoint call on each registered connection in turn. A connection that an
	 * earlier call removed from the registry is skipped (docs/invariants.md TXN-001).
	 */
	private async broadcastToConnections(call: (connection: VirtualTableConnection) => MaybePromise<void>): Promise<void> {
		for (const connection of this.getAllConnections()) {
			if (this.isConnectionRegistered(connection)) await call(connection);
		}
	}

	/**
	 * Combo helper for the swallow-and-retry pattern used in DML-executor
	 * error paths: rollback-to + release, each wrapped in its own try/catch
	 * so a partial broadcast on rollback doesn't prevent release from running,
	 * and a missing-name on release doesn't escape.
	 * @internal
	 */
	public async _rollbackAndReleaseSavepointBroadcast(name: string): Promise<void> {
		try { await this._rollbackToSavepointBroadcast(name); } catch { /* swallow */ }
		try { await this._releaseSavepointBroadcast(name); } catch { /* swallow */ }
	}

	public _clearChangeLog(): void {
		this.transactionManager.clearChangeLog();
	}

	/**
	 * Prepares, binds parameters, executes, and yields result rows for a query.
	 * This is a high-level convenience method for iterating over query results.
	 * The underlying statement is automatically finalized when iteration completes
	 * or if an error occurs.
	 *
	 * In autocommit, a statement that writes begins its implicit transaction before
	 * evaluating any of its expressions, DDL when it runs, and a read-only statement
	 * opens none. The mutex is held for the entire iteration, including the
	 * commit that ends it; a failed commit rejects `next()` or `return()`.
	 *
	 * @param sql The SQL query string to execute.
	 * @param params Optional parameters to bind (array for positional, object for named).
	 * @param options Optional execution options (e.g. an `AbortSignal` for
	 *   cooperative cancellation — checked at row boundaries so iteration can be
	 *   interrupted on a request timeout).
	 * @yields Each result row as an object (`Record<string, SqlValue>`).
	 * @returns An `AsyncIterableIterator` yielding result rows.
	 * @throws MisuseError if the database is closed.
	 * @throws QuereusError on prepare/bind/execution errors (an `AbortError` if the signal fired).
	 *
	 * @example
	 * ```typescript
	 * try {
	 *   for await (const user of db.eval("SELECT * FROM users WHERE status = ?", ["active"])) {
	 *     console.log(`Active user: ${user.name}`);
	 *   }
	 * } catch (e) {
	 *   console.error("Query failed:", e);
	 * }
	 * ```
	 */
	eval(sql: string, params?: SqlParameters | SqlValue[], options?: StatementOptions): AsyncIterableIterator<Record<string, SqlValue>> {
		if (options?.readConcurrency === 'committed') {
			// Routing (parse + compile + eligibility) happens at first pull inside the
			// delegating generator, so an unconsumed iterator holds no resources.
			return this._evalRoutedGenerator(sql, params, options);
		}
		return this._evalSerialized(sql, params, options?.signal, options?.workLimit);
	}

	private _evalSerialized(sql: string, params?: SqlParameters | SqlValue[], signal?: AbortSignal, workLimit?: number): AsyncIterableIterator<Record<string, SqlValue>> {
		return this._iterateSerialized(() => this._evalGenerator(sql, params, signal), signal, workLimit);
	}

	/**
	 * @internal Committed-read routing for {@link eval}: a SINGLE-statement,
	 * concurrent-read-eligible batch runs mutex-free against committed state
	 * (never touching the implicit-transaction lifecycle — the writer owns any
	 * open one); everything else — multi-statement batches included — delegates
	 * to the serialized path with identical semantics. `yield*` forwards
	 * `return()`/`throw()` into the serialized generator, so its
	 * transaction-finalize cleanup still runs on early exit.
	 */
	private async *_evalRoutedGenerator(sql: string, params?: SqlParameters | SqlValue[], options?: StatementOptions): AsyncGenerator<Record<string, SqlValue>> {
		this.checkOpen();
		throwIfAborted(options?.signal);

		let stmt: Statement | null = null;
		try {
			const candidate = this.prepare(sql, params);
			let eligible = false;
			if (candidate.astBatch.length === 1) {
				try {
					// compile() is synchronous — no awaited DDL can interleave.
					eligible = this._isConcurrentReadEligible(candidate.compile());
				} catch (e) {
					// A compile error re-surfaces identically on the serialized path
					// below (compile failures are not memoized), so routing stays
					// error-free. Logged for diagnosability, not swallowed.
					log('eval committed-read routing declined (compile failed): %O', e);
				}
			}
			if (!eligible) {
				await candidate.finalize();
				yield* this._evalSerialized(sql, params, options?.signal, options?.workLimit);
				return;
			}
			stmt = candidate;
			// Params were already bound by prepare(); passing them again would rebind.
			const names = stmt.getColumnNames();
			for await (const row of stmt._iterateConcurrent(undefined, options)) {
				yield rowToObject(row, names);
			}
		} finally {
			if (stmt) {
				await stmt.finalize();
			}
		}
	}

	/**
	 * Internal generator for eval() that prepares the statement, yields its result
	 * rows and finalizes it. Runs inside {@link _iterateSerialized}.
	 * @internal
	 */
	private async *_evalGenerator(sql: string, params?: SqlParameters | SqlValue[], signal?: AbortSignal): AsyncGenerator<Record<string, SqlValue>> {
		// Prepare WITH the parameters so the plan is typed from their values, not
		// from emptiness: `getColumnNames()` below compiles, and a statement compiled
		// before its first bind plans every parameter as ANY (see
		// Statement.establishParameterTypes).
		const stmt = this.prepare(sql, params);

		try {
			if (stmt.astBatch.length === 0) {
				return;
			}

			if (stmt.astBatch.length > 1) {
				// Multi-statement batch: execute all but the last statement,
				// then yield results from the last statement. The one commit comes after
				// that, so what it checks counts against the last statement's work limit.
				for (let i = 0; i < stmt.astBatch.length - 1; i++) {
					await this._executeSingleStatement(stmt.astBatch[i], params, signal);
					this.renewWorkBudget();
				}

				const lastStmt = new Statement(this, [stmt.astBatch[stmt.astBatch.length - 1]], 0, params);
				this.statements.add(lastStmt);
				try {
					// Params were already bound (and their types inferred) by the constructor;
					// don't re-pass them or _iterateRowsRaw would rebind + re-validate every
					// value. Same reasoning as Database.get.
					const names = lastStmt.getColumnNames();
					for await (const row of lastStmt._iterateRowsRaw(undefined, signal)) {
						yield rowToObject(row, names);
					}
				} finally {
					await lastStmt.finalize();
				}
			} else {
				// Params were already bound by prepare() above — see Database.get.
				const names = stmt.getColumnNames();
				for await (const row of stmt._iterateRowsRaw(undefined, signal)) {
					yield rowToObject(row, names);
				}
			}
		} finally {
			await stmt.finalize();
		}
	}

	/**
	 * Builds and optimizes the plan for a statement.
	 *
	 * `schemaPath` (internal) overrides the session default search path for
	 * unqualified-name resolution — used by the stored-body seams (view /
	 * materialized-view bodies) to resolve against the owning object's home
	 * schema instead of the caller's path. See {@link _homeSchemaPath}.
	 */
	getPlan(sqlOrAst: string | AST.AstNode, schemaPath?: string[]): PlanNode {
		return this._getPlanWithDependencies(sqlOrAst, schemaPath).plan;
	}

	/**
	 * @internal {@link getPlan}, also returning the build's schema dependencies — what a
	 * caller needs to learn which objects the build resolved but the optimized tree no
	 * longer names (an inlined view body records a `view_read` there and leaves no node) —
	 * and the built plan before optimization, which still holds every call constant folding
	 * replaced with its value.
	 */
	_getPlanWithDependencies(sqlOrAst: string | AST.AstNode, schemaPath?: string[]): { plan: PlanNode; builtPlan: PlanNode; schemaDependencies: BuildTimeDependencyTracker } {
		this.checkOpen();

		let ast: AST.AstNode;
		let originalSqlString: string | undefined = undefined;

		if (typeof sqlOrAst === 'string') {
			originalSqlString = sqlOrAst;
			const parser = new Parser();
			try {
				ast = parser.parse(originalSqlString);
			} catch (err) {
				const error = err instanceof QuereusError ? err : new QuereusError(String(err), StatusCode.ERROR, err instanceof Error ? err : undefined);
				errorLog("Failed to parse SQL for query plan: %O", error);
				throw error;
			}
		} else {
			ast = sqlOrAst;
		}

		const { plan, schemaDependencies } = this._buildPlan([ast as AST.Statement], undefined, schemaPath);

		if (plan.statements.length === 0) return { plan, builtPlan: plan, schemaDependencies }; // No-op for this AST

		return { plan: this.optimizer.optimize(plan, this) as BlockNode, builtPlan: plan, schemaDependencies };
	}

	/**
	 * Gets a detailed representation of the query plan for debugging.
	 * @param sql The SQL statement to plan.
	 * @param options Optional formatting options. If not provided, uses concise tree format.
	 * @returns String containing the formatted plan tree.
	 */
	getDebugPlan(sql: string, options?: { verbose?: boolean; expandNodes?: string[]; maxDepth?: number }): string {
		this.checkOpen();
		const plan = this.getPlan(sql);

		if (options?.verbose) {
			// Use the original detailed JSON format
			return serializePlanTree(plan);
		} else {
			// Use the new concise tree format
			return formatPlanTree(plan, {
				concise: true,
				expandNodes: options?.expandNodes || [],
				maxDepth: options?.maxDepth,
				showPhysical: true
			});
		}
	}

	/**
	 * Prepares a statement with debug options enabled.
	 * @param sql The SQL statement to prepare.
	 * @param debug Debug options to enable.
	 * @returns A Statement with debug capabilities.
	 */
	prepareDebug(sql: string, debug: DebugOptions): Statement {
		this.checkOpen();
		log('Preparing SQL with debug options: %s', sql);

		const stmt = new Statement(this, sql);
		stmt._debugOptions = debug;

		this.statements.add(stmt);
		return stmt;
	}

	/** @internal */
	_getVtabModule(name: string): { module: AnyVirtualTableModule, auxData?: unknown } | undefined {
		// Delegate to SchemaManager
		return this.schemaManager.getModule(name);
		// return this.registeredVTabs.get(name.toLowerCase()); // Old implementation
	}

	/** @internal */
	_findTable(tableName: string, dbName?: string): TableSchema | undefined {
		return this.schemaManager.findTable(tableName, dbName);
	}

	/**
	 * Returns a public handle to a table for inspection and per-table event
	 * subscription. Returns `undefined` if the table does not exist or its
	 * owning module is not registered.
	 *
	 * The returned {@link Table} is a snapshot: its `schema` reference is
	 * frozen at acquisition time. If the table is dropped or recreated, the
	 * handle keeps the original schema, but no further events for that name
	 * will arrive. Re-acquire after schema changes if you need fresh state.
	 *
	 * After {@link Database.close}, the handle's event emitter reference
	 * remains valid (the module instance outlives the database) but the
	 * database-level aggregator is unhooked, so local subscriptions on the
	 * module emitter still fire only as long as the module itself remains
	 * active.
	 *
	 * @param schemaName The schema name ('main', 'temp', or an attached
	 *   schema). Pass `undefined` to use the current default schema.
	 * @param tableName  The table name (case-insensitive resolution).
	 *
	 * @example
	 * ```typescript
	 * const table = db.getTable('main', 'users');
	 * const tableEmitter = table?.getEventEmitter();
	 * const off = tableEmitter?.onDataChange?.((event) => {
	 *   if (event.tableName === 'users') console.log(event);
	 * });
	 * ```
	 */
	getTable(schemaName: string | undefined, tableName: string): Table | undefined {
		this.checkOpen();
		const tableSchema = this.schemaManager.getTable(schemaName, tableName);
		if (!tableSchema) return undefined;
		const moduleName = tableSchema.vtabModuleName;
		if (!moduleName) return undefined;
		const moduleInfo = this.schemaManager.getModule(moduleName);
		if (!moduleInfo) return undefined;
		return new Table(tableSchema, moduleName, moduleInfo.module, this);
	}

	/**
	 * @internal Resolve `funcName/nArg` to whatever is registered under that name — the
	 * user's function when one shadows a built-in. Correct for anything that then reads
	 * the resolved schema's own declared properties; WRONG for a caller whose rewrite is
	 * sound only for the built-in's semantics, which must use {@link _findBuiltinFunction}.
	 */
	_findFunction(funcName: string, nArg: number): FunctionSchema | undefined {
		return this.schemaManager.findFunction(funcName, nArg);
	}

	/**
	 * @internal Resolve `funcName/nArg` ONLY when it is the built-in registration.
	 * Returns `undefined` when the name has been taken over by a user function, so a
	 * caller whose rewrite is sound only for built-in semantics cannot accidentally
	 * pick up the shadow. See {@link _isBuiltinFunction} for why a name (or a second
	 * lookup) cannot answer this.
	 */
	_findBuiltinFunction(funcName: string, nArg: number): FunctionSchema | undefined {
		const schema = this._findFunction(funcName, nArg);
		return this._isBuiltinFunction(schema) ? schema : undefined;
	}

	/**
	 * @internal True when `schema` is one of the schemas this database registered from
	 * {@link BUILTIN_FUNCTIONS} — i.e. the real built-in, not a same-named user function.
	 *
	 * Name resolution cannot answer this: `addFunction` overwrites by `name/numArgs`, so
	 * after `db.createAggregateFunction('min', …)` both the planner's resolution and
	 * {@link _findFunction} return the SHADOW, and comparing the two only ever proves
	 * they agree with each other. Any rule whose rewrite is sound only for the built-in's
	 * semantics (e.g. `minmax-index-boundary` truncating a source to one ordered row)
	 * must gate on identity here instead. Identity-based, so a user schema cannot
	 * declare its way in.
	 */
	_isBuiltinFunction(schema: FunctionSchema | undefined): boolean {
		return schema !== undefined && this.builtinFunctionSchemas.has(schema);
	}

	/**
	 * @internal Build a fresh top-level {@link PlanningContext} (global → parameter scope,
	 * default schema path, an empty dependency tracker). The shared seam {@link _buildPlan}
	 * builds its planning context from, and a throwaway context the static updateability
	 * surfaces (`func/builtins/schema.ts`) use to plan a view body / run an insertability
	 * probe — whose `schemaDependencies` are discarded (the read TVF already discards the body
	 * plan's), so a fresh tracker per call is correct.
	 *
	 * `scan` — see {@link ExistingRowScanPlanning}.
	 */
	_buildProbeContext(paramsOrTypes?: SqlParameters | SqlValue[] | Map<string | number, ScalarType>, schemaPathOverride?: string[], scan?: ExistingRowScanPlanning): PlanningContext {
		const globalScope = new GlobalScope(this.schemaManager);

		// If we received parameter values, infer their types
		// If we received explicit parameter types, use them as-is
		const parameterTypes = paramsOrTypes instanceof Map
			? paramsOrTypes
			: getParameterTypes(paramsOrTypes);

		// This ParameterScope is for the entire batch. It has globalScope as its parent.
		const parameterScope = new ParameterScope(globalScope, parameterTypes);

		// The caller's override (a stored body's home-schema path), else the
		// session default from options
		const schemaPath = schemaPathOverride ?? parseSchemaPath(this.options.getStringOption('schema_path'));

		return {
			db: this,
			schemaManager: this.schemaManager,
			parameters: paramsOrTypes instanceof Map ? {} : (paramsOrTypes ?? {}),
			scope: scan?.noEnvelopeContextTable ? noEnvelopeCheckScope(parameterScope, scan.noEnvelopeContextTable) : parameterScope,
			cteNodes: new Map(),
			schemaDependencies: new BuildTimeDependencyTracker(),
			schemaCache: new Map(),
			cteDescriptors: new Map(),
			outputScopes: new Map(),
			schemaPath,
			rowSourceOverrides: scan?.rowSourceOverrides,
			storedRowsOf: scan?.storedRowsOf,
		};
	}

	/** @internal `schemaPathOverride` — see {@link getPlan} / {@link _homeSchemaPath}. `scan` — see {@link ExistingRowScanPlanning}. */
	_buildPlan(statements: AST.Statement[], paramsOrTypes?: SqlParameters | SqlValue[] | Map<string | number, ScalarType>, schemaPathOverride?: string[], scan?: ExistingRowScanPlanning): BuildPlanResult {
		const ctx = this._buildProbeContext(paramsOrTypes, schemaPathOverride, scan);
		const plan = buildBlock(ctx, statements);
		return { plan, schemaDependencies: ctx.schemaDependencies };
	}

	/**
	 * @internal Compose the schema path a stored object's body resolves under:
	 * the owning object's schema first, then the session default path (deduped).
	 * A view / materialized-view body written next to its tables must find them
	 * regardless of the *reader's* path — the body is planned against this path
	 * at create time, at reference/refresh/maintenance re-plan time, and by the
	 * static updateability probes. The default path (not the calling statement's
	 * `with schema` path) is the base so a caller's per-statement path never
	 * leaks into a stored object's resolution.
	 */
	_homeSchemaPath(homeSchemaName: string): string[] {
		// NOTE: re-parses the schema_path option on every body plan; if body
		// re-plans ever show up hot, memoize on the option's change hook.
		const defaultPath = parseSchemaPath(this.options.getStringOption('schema_path')) ?? ['main', 'temp'];
		const lowerHome = homeSchemaName.toLowerCase();
		return [homeSchemaName, ...defaultPath.filter(s => s.toLowerCase() !== lowerHome)];
	}

	/**
	 * @internal Registers an active VirtualTable connection for transaction management.
	 * Inside a transaction that is not closing, the connection joins it: `begin()`,
	 * then the active savepoint depths. Registered while a transaction is closing, it
	 * receives no calls for that transaction and joins at the next begin. See
	 * docs/module-authoring-transactions.md § Connection lifecycle.
	 *
	 * A rejected `begin()` rejects the registration and leaves the connection
	 * unregistered: one that never began gets no commit, so keeping it registered
	 * would silently drop whatever the module then wrote through it.
	 *
	 * @param connection The connection to register
	 */
	async registerConnection(connection: VirtualTableConnection): Promise<void> {
		this.activeConnections.set(connection.connectionId, connection);
		log(`Registered connection ${connection.connectionId} for table ${connection.tableName}`);

		try {
			await this.transactionManager.joinConnection(connection);
		} catch (error) {
			if (this.isConnectionRegistered(connection)) {
				this.activeConnections.delete(connection.connectionId);
			}
			throw error;
		}
	}

	/**
	 * @internal Commits one connection ahead of the open transaction and brings it
	 * back into it. For engine paths whose later steps read that connection's rows
	 * as committed; a failure rolls the whole transaction back. `onCommitted` runs
	 * once the commit itself has resolved, before the connection is begun again. See
	 * `TransactionManager.commitConnectionEarly`.
	 */
	async _commitConnectionEarly(connection: VirtualTableConnection, onCommitted?: () => void): Promise<void> {
		await this.transactionManager.commitConnectionEarly(connection, onCommitted);
	}

	/**
	 * @internal Records a registered connection as a maintained table's backing connection,
	 * which the coordinated commit reaches after every other connection. Called wherever the
	 * engine resolves one (`getBackingConnection`). See `TransactionManager.markBackingConnection`.
	 */
	_markBackingConnection(connection: VirtualTableConnection): void {
		this.transactionManager.markBackingConnection(connection);
	}

	/**
	 * @internal Unregisters an active VirtualTable connection.
	 * @param connectionId The ID of the connection to unregister
	 */
	unregisterConnection(connectionId: string): void {
		const connection = this.activeConnections.get(connectionId);
		if (connection) {
			// Don't disconnect during implicit transactions - let the transaction coordinate
			if (this.transactionManager.isImplicitTransaction()) {
				log(`Deferring disconnect of connection ${connectionId} until implicit transaction completes`);
				return;
			}

			this.activeConnections.delete(connectionId);
			log(`Unregistered connection ${connectionId} for table ${connection.tableName}`);
		}
	}

	/**
	 * @internal Gets an active connection by ID.
	 * @param connectionId The connection ID to look up
	 * @returns The connection if found, undefined otherwise
	 */
	getConnection(connectionId: string): VirtualTableConnection | undefined {
		return this.activeConnections.get(connectionId);
	}

	/**
	 * @internal Removes all active connections for a specific table.
	 * Unlike unregisterConnection, this bypasses the implicit transaction deferral
	 * because the table is being dropped and its connections are definitively stale.
	 */
	removeConnectionsForTable(schemaName: string, tableName: string): void {
		const qualifiedName = `${schemaName}.${tableName}`.toLowerCase();
		for (const [id, conn] of this.activeConnections) {
			if (conn.tableName.toLowerCase() === qualifiedName) {
				this.activeConnections.delete(id);
				log(`Removed stale connection ${id} for dropped table ${qualifiedName}`);
			}
		}
	}

	/**
	 * @internal Force-removes one connection by id.
	 * Unlike unregisterConnection, this bypasses the implicit transaction deferral —
	 * the caller has established that this specific connection is definitively stale.
	 */
	removeConnection(connectionId: string): void {
		const connection = this.activeConnections.get(connectionId);
		if (connection) {
			this.activeConnections.delete(connectionId);
			log(`Removed stale connection ${connectionId} for table ${connection.tableName}`);
		}
	}

	/**
	 * @internal Gets all active connections for a specific table.
	 * @param tableName The name of the table
	 * @returns Array of connections for the table
	 */
	getConnectionsForTable(tableName: string): VirtualTableConnection[] {
		const normalized = tableName.toLowerCase();
		const simpleName = normalized.includes('.') ? normalized.substring(normalized.lastIndexOf('.') + 1) : normalized;
		return Array.from(this.activeConnections.values())
			.filter(conn => {
				const connName = conn.tableName.toLowerCase();
				return connName === normalized || connName === simpleName;
			});
	}

	/** @internal See `DatabaseInternal.getActiveSavepointDepth`. */
	getActiveSavepointDepth(): number {
		return this.transactionManager.getActiveSavepointDepth();
	}

	/**
	 * @internal Gets all active connections.
	 * @returns Array of all active connections
	 */
	getAllConnections(): VirtualTableConnection[] {
		return Array.from(this.activeConnections.values());
	}

	/** @internal See `TransactionManagerContext.isConnectionRegistered`. */
	isConnectionRegistered(connection: VirtualTableConnection): boolean {
		return this.activeConnections.get(connection.connectionId) === connection;
	}

	/**
	 * Disconnects and removes all active connections.
	 * Called during database close.
	 */
	private async disconnectAllConnections(): Promise<void> {
		const connections = Array.from(this.activeConnections.values());
		log(`Disconnecting ${connections.length} active connections`);

		const disconnectPromises = connections.map(async (conn) => {
			try {
				await conn.disconnect();
			} catch (error) {
				errorLog(`Error disconnecting connection ${conn.connectionId}: %O`, error);
			}
		});

		await Promise.allSettled(disconnectPromises);
		this.activeConnections.clear();
	}

	private checkOpen(): void {
		if (!this.isOpen) throw new MisuseError("Database is closed");
	}

	public async runGlobalAssertions(sink?: AssertionViolation[]): Promise<void> {
		await this.assertionEvaluator.runGlobalAssertions(sink);
	}

	/** @internal Install (or clear, with `null`) the report-mode sink the next
	 *  commit's global-assertion pass collects into instead of throwing. Used by
	 *  the external-row ingestion seam around its implicit commit; see
	 *  {@link ingestExternalRowChanges} and `database-transaction.ts`. */
	public _setPendingCommitAssertionSink(sink: AssertionViolation[] | null): void {
		this.transactionManager.setPendingCommitAssertionSink(sink);
	}

	/** @internal Parent-side RESTRICT suppression flag — see {@link _setFkRestrictSuppressed}. */
	private _fkRestrictSuppressed = false;

	/** @internal Parent-side RESTRICT suppression. While set, the parent-side FK
	 *  RESTRICT pre-checks ({@link assertTransitiveRestrictsForParentMutation} and its
	 *  callees) early-return. Cascade / set-null / set-default propagation is unaffected.
	 *  Returns the prior value so the caller restores it in a `finally` (supports nesting).
	 *
	 *  Its one caller is the trust-the-origin external-row apply path: the origin already
	 *  enforced RESTRICT at its own commit, so re-enforcing it on the receiver would wedge
	 *  the sync stream. Set for the duration of an apply batch (mutex held, so no concurrent
	 *  statement observes it) and honored by every nested cascade DML and MV-maintenance FK
	 *  pass. The batch issues DML only, so the DROP TABLE referencing-children guard does not
	 *  read this flag; it asks {@link _areDropReferenceGuardsWaived}. */
	public _setFkRestrictSuppressed(value: boolean): boolean {
		const prior = this._fkRestrictSuppressed;
		this._fkRestrictSuppressed = value;
		return prior;
	}

	/** @internal Whether parent-side RESTRICT suppression is active — see
	 *  {@link _setFkRestrictSuppressed}. */
	public _isFkRestrictSuppressed(): boolean {
		return this._fkRestrictSuppressed;
	}

	/** @internal Apply-schema unwind flag — see {@link _setSchemaUnwinding}. */
	private _schemaUnwinding = false;

	/** @internal Marks that the DDL re-entering the executor is the undo journal of a
	 *  failed `apply schema`. While set, the reference guards on DROP COLUMN, DROP TABLE and
	 *  DROP VIEW stand down (through {@link _areDropReferenceGuardsWaived}): they keep a user's
	 *  drop from breaking a working reference, and an unwind is returning to the pre-apply
	 *  catalog, so a reference it breaks belongs to
	 *  an object a later undo removes, was already dangling before the apply, or goes back
	 *  to what it named before the apply. ADD CONSTRAINT also stops judging the constraint
	 *  against the rows and its parent table, and tells the module through the `restoring`
	 *  field of `SchemaChangeInfo`, because the constraint is one the table already had.
	 *  For the same reason CREATE VIEW does not plan the recreated view's body, SET
	 *  MAINTAINED does not scan the re-attached table's declared CHECKs and foreign keys over
	 *  its rows, and neither it nor CREATE MATERIALIZED VIEW applies the full-rebuild size limit.
	 *  `unwindJournal` compares the catalog with its pre-apply rendering afterwards. Set only
	 *  around the journal's statements, with the statement mutex held, so no other statement
	 *  observes it. Returns the prior value so the caller restores it in a `finally`. Docs:
	 *  `docs/schema-undo-plan.md` § Restoring a failed apply. */
	public _setSchemaUnwinding(value: boolean): boolean {
		const prior = this._schemaUnwinding;
		this._schemaUnwinding = value;
		return prior;
	}

	/** @internal Whether an `apply schema` unwind is running — see
	 *  {@link _setSchemaUnwinding}. */
	public _isSchemaUnwinding(): boolean {
		return this._schemaUnwinding;
	}

	/** @internal Internal-drop flag — see {@link _setInternalDrop}. */
	private _internalDrop = false;

	/** @internal Marks a drop as engine scaffolding: no working reference to the object is lost.
	 *  The ALTER PRIMARY KEY shadow rebuild (`rebuildViaShadowTable`) sets it around its own
	 *  `DROP TABLE` of the original, which comes back under the same name, with the same rows,
	 *  before the statement ends. Catalog import (`SchemaManager.dropUnfinishedImport`) sets it to
	 *  drop a table it created and could not fill. While set, the drop path's reference guards stand
	 *  down (see {@link _areDropReferenceGuardsWaived}); nothing else changes, unlike
	 *  {@link _setSchemaUnwinding}. Set only with the statement mutex held, so no other
	 *  statement observes it. Returns the prior value so the caller restores it in a `finally`.
	 *  Docs: `docs/sql-alter.md` § ALTER PRIMARY KEY. */
	public _setInternalDrop(value: boolean): boolean {
		const prior = this._internalDrop;
		this._internalDrop = value;
		return prior;
	}

	/** @internal Whether the guards that refuse a drop because another object still refers to
	 *  what it removes stand down: the foreign-key row check on DROP TABLE, the assertion and
	 *  CHECK / DEFAULT / generated-body guards on DROP TABLE / VIEW / MATERIALIZED VIEW, and the
	 *  DROP COLUMN reference guards. Those guards keep a user's drop from breaking a working
	 *  reference, and two scopes issue drops that break none: an `apply schema` unwind
	 *  ({@link _setSchemaUnwinding}) and an internal drop ({@link _setInternalDrop}). Every
	 *  drop-path reference guard asks this rather than either flag, so a guard added later stands
	 *  down in both scopes. Structural checks (the primary-key column, the last column, the DDL
	 *  transaction policy, module capabilities) never ask it. */
	public _areDropReferenceGuardsWaived(): boolean {
		return this._schemaUnwinding || this._internalDrop;
	}

	/** @internal Apply-schema recreated objects — see {@link _setSchemaRecreatedObjects}. */
	private _schemaRecreatedObjects: ReadonlySet<string> = new Set();

	/** @internal Holds the `objectRefKey`s of the objects the running `apply schema` plan drops
	 *  and creates again under the same name. A forward `DROP` of one of them passes the
	 *  expression guard (`assertNoExpressionDependsOn`), because the object comes straight back;
	 *  the CHECKs that reach it are then checked against the existing rows after the plan's last
	 *  step. Unlike {@link _setSchemaUnwinding} this judges nothing less, it only moves the
	 *  judgement to where the new object exists. An object removed for good is held by
	 *  {@link _setSchemaReleasedObjects} instead. Set only with the statement mutex held, so no
	 *  other statement observes it. Returns the prior value so the caller restores it in a
	 *  `finally`. Docs: `docs/schema-declarative.md` § Redefining what a rule reads. */
	public _setSchemaRecreatedObjects(keys: ReadonlySet<string>): ReadonlySet<string> {
		const prior = this._schemaRecreatedObjects;
		this._schemaRecreatedObjects = keys;
		return prior;
	}

	/** @internal What the running `apply schema` plan recreates — see
	 *  {@link _setSchemaRecreatedObjects}. Empty outside a migration. */
	public _getSchemaRecreatedObjects(): ReadonlySet<string> {
		return this._schemaRecreatedObjects;
	}

	/** @internal Apply-schema released objects — see {@link _setSchemaReleasedObjects}. */
	private _schemaReleasedObjects: ReadonlySet<string> = new Set();

	/** @internal Holds the `objectRefKey`s of the objects the running `apply schema` plan drops for
	 *  good while no rule of the declared schema reaches them (`SchemaDiff.releasedDrops`). A forward
	 *  `DROP` of one of them passes the expression guard (`assertNoExpressionDependsOn`) for a rule on
	 *  a table in the applied schema, because the plan drops or rewrites every such rule; a rule
	 *  on another schema's table still refuses it. The object does not exist after the plan, so unlike
	 *  {@link _setSchemaRecreatedObjects} no rows are judged for it; the apply instead fails if any
	 *  rule still reaches it then. Same holding contract as that holder: set only with the statement
	 *  mutex held, prior value restored in a `finally`. Docs: `docs/schema-declarative.md` § Redefining
	 *  what a rule reads. */
	public _setSchemaReleasedObjects(keys: ReadonlySet<string>): ReadonlySet<string> {
		const prior = this._schemaReleasedObjects;
		this._schemaReleasedObjects = keys;
		return prior;
	}

	/** @internal What the running `apply schema` plan removes with its rules — see
	 *  {@link _setSchemaReleasedObjects}. Empty outside a migration. */
	public _getSchemaReleasedObjects(): ReadonlySet<string> {
		return this._schemaReleasedObjects;
	}

	/** @internal The running apply's migration — see {@link _setSchemaMigration}. */
	private _schemaMigration: SchemaMigration | undefined;

	/** @internal Marks that an `apply schema` is running its migration steps, so the catalog
	 *  may be one that never officially exists, and {@link _isConcurrentReadEligible} refuses.
	 *  Work done meanwhile can also ask later whether that migration was `restored`.
	 *  Unlike the flags beside it this one is read outside the statement mutex, because
	 *  committed reads are routed without it. Returns the prior value so the caller restores
	 *  it in a `finally`. Docs: `docs/schema-declarative.md` § Yielding during an apply. */
	public _setSchemaMigration(migration: SchemaMigration | undefined): SchemaMigration | undefined {
		const prior = this._schemaMigration;
		this._schemaMigration = migration;
		return prior;
	}

	/** @internal The migration steps being run or unwound now, if any — see
	 *  {@link _setSchemaMigration}. */
	public _getSchemaMigration(): SchemaMigration | undefined {
		return this._schemaMigration;
	}

	/** @internal Rebuild refusal flag — see {@link _setPrimaryKeyRebuildRefused}. */
	private _primaryKeyRebuildRefused = false;

	/** @internal Marks that the DDL re-entering the executor belongs to an `apply schema` in
	 *  which a primary-key rebuild would not be the only effect, so `runAlterPrimaryKey`
	 *  refuses to fall back to one: the rebuild commits part-way, which would commit the apply's
	 *  earlier steps and could not be undone by its later ones. A native re-key is unaffected.
	 *  Held around the whole migration loop, so an undo that would need a rebuild is refused too,
	 *  and only with the statement mutex held, so no other statement observes it. Returns the
	 *  prior value so the caller restores it in a `finally`. Docs: `docs/schema-undo-plan.md`
	 *  § A primary-key rebuild. */
	public _setPrimaryKeyRebuildRefused(value: boolean): boolean {
		const prior = this._primaryKeyRebuildRefused;
		this._primaryKeyRebuildRefused = value;
		return prior;
	}

	/** @internal Whether a primary-key rebuild is refused — see
	 *  {@link _setPrimaryKeyRebuildRefused}. */
	public _isPrimaryKeyRebuildRefused(): boolean {
		return this._primaryKeyRebuildRefused;
	}

	/** @internal FK cascade re-entry flag — see {@link _setFkCascadeReentry}. */
	private _fkCascadeReentry = false;

	/** @internal Marks that the DML currently re-entering the executor is one of
	 *  Quereus's own FK cascade child writes (cascade DELETE / UPDATE, SET NULL,
	 *  SET DEFAULT — physical or lens), not a direct user DML on the child table.
	 *  Set only for the duration of each cascade child write by
	 *  `withFkCascadeReentry` in `runtime/foreign-key-actions.ts`, so a host vtab
	 *  module can distinguish a cascade re-entry from a user write on the same
	 *  child and suppress redundant child-side FK re-validation only for the
	 *  former. Independent of {@link _setFkRestrictSuppressed} (a cascade path may
	 *  legitimately have both semantics in play). Returns the prior value so the
	 *  caller restores it in a `finally` — nesting-safe: an inner cascade restores
	 *  to the outer's `true`, the outermost to `false`, and a thrown cascade cannot
	 *  latch the flag on. Inside Quereus only the DML executor reads it, to withhold
	 *  `UpdateArgs.writeScope` from cascade child writes; otherwise it exposes the
	 *  signal the host consumes. */
	public _setFkCascadeReentry(value: boolean): boolean {
		const prior = this._fkCascadeReentry;
		this._fkCascadeReentry = value;
		return prior;
	}

	/** @internal Whether the current DML re-entry is a Quereus FK cascade child
	 *  write — see {@link _setFkCascadeReentry}. */
	public _isFkCascadeReentry(): boolean {
		return this._fkCascadeReentry;
	}

	/**
	 * Subscribe to changes described by a {@link ChangeScope}.
	 *
	 * The watcher fires its handler **after** a transaction commits (mirrors
	 * assertion COMMIT eval), once per commit, with all matching watches in
	 * a single {@link WatchEvent}. Handler errors are caught and logged —
	 * they do not roll the commit back (assertions own that contract).
	 *
	 * The commit calls the handler but does not wait for a promise it returns. The
	 * statement that committed waits for it after releasing the execution mutex, so
	 * a handler may await a statement on this database. After its first `await`, a
	 * handler has no ordering against other work; see `docs/change-scope.md`
	 * § Handler ordering.
	 *
	 * Validation is synchronous:
	 * - Throws if `scope.unboundParameters` is non-empty (caller must
	 *   `bindParameters(scope, params)` first).
	 * - Throws if any referenced table or column does not exist in the
	 *   current schema.
	 *
	 * If a watched table is later dropped or renamed, or altered in a way that
	 * could make the scope wrong (its columns, its primary key, or a constraint
	 * dropped or replaced), the subscription is **invalidated and disposed**;
	 * re-subscribe to continue watching. Statistics, plain indexes, defaults,
	 * table and column tags and added constraints leave it in place. See
	 * `docs/change-scope.md` § Schema-change invalidation.
	 *
	 * @returns A {@link Subscription} handle whose `unsubscribe()` is
	 *   idempotent and releases capture-spec demand.
	 */
	watch(scope: ChangeScope, handler: WatchHandler): Subscription {
		this.checkOpen();
		return this.watcherManager.watch(scope, handler);
	}

	/** @internal Invoked by the TransactionManager after a successful commit
	 *  and before the change log is cleared. */
	public async runPostCommitWatchers(): Promise<void> {
		await this.watcherManager.runPostCommit();
	}

	/** @internal Keeps an asynchronous watch handler's promise for the current mutex hold.
	 *  Every commit path holds the mutex; with none held, the handler still runs and
	 *  logs its own failure, and nothing waits for it. */
	public deferWatchHandler(settled: Promise<void>): void {
		this.watchHandlersOfHold?.push(settled);
	}

	/** @internal Invoked by the TransactionManager in the same post-commit window as
	 *  {@link runPostCommitWatchers}. Feeds auto-analyze (when `auto_analyze` is on) and
	 *  the cardinality-feedback observations the transaction held (always). `counts` is
	 *  a thunk built at most once, and never when neither consumer needs it. */
	public recordCommittedChangeCounts(counts: () => Map<string, number>): void {
		let built: Map<string, number> | undefined;
		const memo = (): Map<string, number> => built ??= counts();
		try {
			if (this.options.getBooleanOption('auto_analyze')) this.autoAnalyzeManager.recordCommit(memo());
		} finally {
			// Even when auto-analyze throws: held observations must not outlive their transaction.
			this.cardinalityFeedbackManager.onCommitted(memo);
		}
	}

	/** @internal Invoked by the TransactionManager whenever work of the open transaction
	 *  is undone (rollback, failed commit, `rollback to savepoint`). */
	public transactionRolledBack(): void {
		this.cardinalityFeedbackManager.onRolledBack();
	}

	/** @internal Auto-analyze staleness bookkeeping and background refresh scheduler. */
	public get _autoAnalyze(): AutoAnalyzeManager {
		return this.autoAnalyzeManager;
	}

	/** @internal The observed row-count overlay the planner consults before the catalog. */
	public get _cardinalityFeedback(): CardinalityFeedbackManager {
		return this.cardinalityFeedbackManager;
	}

	/** @internal Every source the planner ranks for a base table's size (`plannedRowCount`). */
	public get _rowCountSources(): RowCountSources {
		return this.rowCountSources;
	}

	/** Tells every live prepared statement that `key`'s observed size shifted; each decides whether its plan reads it. */
	private noteCardinalityShift(key: string): void {
		for (const stmt of this.statements) stmt._noteCardinalityShift(key);
	}

	/** @internal A fresh per-execution observation sink, or `undefined` when `cardinality_feedback` is off. */
	public _beginCardinalityObservations(): CardinalityObservations | undefined {
		return this.options.getBooleanOption('cardinality_feedback') ? this.cardinalityFeedbackManager.beginObservations() : undefined;
	}

	/**
	 * @internal Hand one finished execution's observations to the overlay. Call after the
	 * execution's scans are torn down. Bookkeeping: a failure is logged, never thrown into
	 * the statement it describes.
	 */
	public _publishCardinalityObservations(observations: CardinalityObservations | undefined, readCommitted: boolean): void {
		if (!observations || observations.isEmpty) return;
		try {
			this.cardinalityFeedbackManager.publish(observations, { readCommitted });
		} catch (e) {
			warnLog('Cardinality feedback publication failed: %O', e);
		}
	}

	/**
	 * @internal Resolves once no automatic statistics refresh is armed or in flight.
	 *
	 * Determinism seam for tests: any armed debounce timer is fired immediately rather
	 * than waited out, so a test asserts on refreshed statistics without sleeping. It
	 * does not bypass the open-transaction deferral — see {@link AutoAnalyzeManager.whenIdle}.
	 */
	public _whenAutoAnalyzeIdle(): Promise<void> {
		return this.autoAnalyzeManager.whenIdle();
	}

	/**
	 * Fire all active watchers whose scope includes `schema.table`, as if the
	 * whole table changed, **without** a local commit. For hosts whose tables
	 * are backed by an external/replicated store (e.g. the optimystic vtab) that
	 * learns of remote writes out-of-band, so the change never touches this
	 * `Database`'s commit change-log and the post-commit watcher path would
	 * otherwise never fire.
	 *
	 * Coarse by design: handlers receive a global (whole-table) {@link WatchEvent}
	 * — `full` watches fire with empty `hits`; `rows`/`rowsByGroup` watches
	 * surface all their registered literal values as possibly-changed; `groups`
	 * fire with empty hits. Over-firing only costs the consumer an extra
	 * re-query; it never misses a change. A no-op when no subscription matches.
	 * Async to mirror the post-commit watcher path (handlers may be async).
	 *
	 * When the host has the actual row images, prefer the precise,
	 * in-transaction {@link ingestExternalRowChanges} seam instead: row-granular
	 * watch hits at commit, plus MV maintenance, assertion evaluation, and
	 * opt-in FK actions.
	 *
	 * Neither maintains nor marks the materialized views over the table: a host that
	 * cannot supply row images calls {@link markMaterializedViewBehind} first, for each
	 * view over the table, and then this.
	 *
	 * @param tableName  The table whose watchers to fire.
	 * @param schemaName Defaults to the current schema
	 *   (`schemaManager.getCurrentSchemaName()`).
	 */
	public async notifyExternalChange(tableName: string, schemaName?: string): Promise<void> {
		this.checkOpen();
		const schema = schemaName ?? this.schemaManager.getCurrentSchemaName();
		const fqName = `${schema}.${tableName}`.toLowerCase();
		await this.watcherManager.notifyExternalTableChange(fqName);
	}

	/**
	 * Batch ingestion seam for externally-applied row changes: drives the
	 * post-write pipeline — change capture (`Database.watch` post-commit
	 * dispatch + commit-time global assertions), batch-amortized row-time
	 * materialized-view maintenance, and opt-in parent-side FK actions — for
	 * writes the caller has already applied directly to module storage,
	 * bypassing the DML executor. The precise, in-transaction alternative to
	 * the coarse whole-table {@link notifyExternalChange}.
	 *
	 * `changes` is a flat ordered array; same-row changes must appear in event
	 * order (each change's `oldRow` must be the true before-image of *that*
	 * change — the prior change's `newRow`). The FK-actions facet re-reads
	 * post-write merged storage and is order-independent for realistic batch
	 * shapes (see `docs/sync-transactions.md` § Transactional Integrity During Sync for the
	 * (E)/(F) exotic-topology caveats). The seam
	 * trusts the origin — it re-validates NOTHING (no CHECK / NOT NULL /
	 * UNIQUE / child-side FK existence), and it does NOT emit module data
	 * events (the external writer owns those, including the `remote` flag).
	 *
	 * Transaction contract: runs inside the caller's active transaction when
	 * one exists (the reported rows must already be visible to a vtab read
	 * within it — the residual/full-rebuild maintenance arms re-read the
	 * source); otherwise begins an implicit transaction it commits at batch
	 * end. The batch's DERIVED effects are atomic via a batch savepoint; a
	 * mid-batch error unwinds them all (the externally-applied storage rows
	 * are NOT unwound by Quereus). Serialized via the exec mutex — do NOT call
	 * from within statement execution or vtab callbacks (deadlock); the
	 * two-arg `_maintainRowTimeCoveringStructures` is the seam for that
	 * context. See `docs/mv-ingestion.md` § External row-change
	 * ingestion for the full contract.
	 *
	 * Returns the collected commit-time global-assertion violations. With the
	 * default `assertionFailureMode: 'throw'` a violation throws (and rolls the
	 * batch's derived effects back) so the returned list is always empty; with
	 * `'report'` — honored only for the seam-owned implicit transaction with
	 * capture on — a violation is collected and the batch still commits (derived
	 * effects land, watch dispatches), so the returned list names every violated
	 * assertion. Empty in every other case.
	 */
	public async ingestExternalRowChanges(
		changes: readonly ExternalRowChange[],
		options?: IngestExternalChangesOptions,
	): Promise<IngestExternalChangesResult> {
		this.checkOpen();
		return ingestExternalRowChangeBatch(this, changes, options);
	}

	/**
	 * {@link ingestExternalRowChanges} for a caller that has not written yet: runs
	 * `write` — the caller's direct storage write, resolving with the changes it made —
	 * and then the ingestion pipeline over them, all in ONE exec-mutex hold. No statement
	 * can commit between whatever `write` reads and what it writes, nor between the write
	 * and the pipeline that reports it, so a caller that decides per row what to write
	 * (from the stored row, or from what local statements have changed) decides against
	 * state that cannot move under it.
	 *
	 * `write` runs before any transaction is begun, as a write made before calling
	 * {@link ingestExternalRowChanges} would, and must not re-enter the engine (no
	 * `exec`/`eval`/seam call: the mutex is held). `SchemaManager.setConstraintVerification`
	 * is not such a call: made inside `write` before a storage write that breaks a NOT NULL,
	 * it drops every plan relying on that NOT NULL while no statement can be running
	 * (docs/module-capabilities.md § Constraint verification state). Resolving with no changes ingests
	 * nothing. Every other part of the contract is {@link ingestExternalRowChanges}'s;
	 * see `docs/mv-ingestion.md`.
	 *
	 * With `outsideTransaction`, waits until no transaction is open before it runs `write`.
	 * A `write` to committed storage needs that: made inside another caller's transaction,
	 * it is lost when that transaction commits rows it built before the write, and derived
	 * effects follow that transaction's rollback while the written rows stay. Off by default,
	 * because a caller may only want the mutex for a moment, and one whose own transaction is
	 * open would wait for itself.
	 */
	public async ingestExternalRowWrite(
		write: () => Promise<readonly ExternalRowChange[]>,
		options?: IngestExternalRowWriteOptions,
	): Promise<IngestExternalChangesResult> {
		this.checkOpen();
		return ingestExternalRowWriteBatch(this, write, options);
	}

	/**
	 * Say that a materialized view's stored rows are missing changes to its sources, made where
	 * this `Database` could not see them, by another machine for instance. For a host that
	 * cannot describe those changes row by row; one that can uses {@link ingestExternalRowChanges}
	 * and never needs this.
	 *
	 * Until a refresh, the view and every materialized view that reads it are **behind**:
	 *  - a query that names one computes its body from the sources, as for a plain view;
	 *  - the optimizer does not answer other queries from its rows;
	 *  - writes to its sources are not maintained into it, and {@link isMaintenanceLive} is false.
	 *
	 * `refresh materialized view` and {@link refreshAllMaterializedViews} rebuild the rows and end
	 * the state, unless the view is marked again while they run.
	 *
	 * Synchronous: takes no lock, runs no query, and is not undone by a rollback. Safe to call
	 * from a module callback, including while a statement or a refresh of the same view is running;
	 * a statement already running finishes on the rows it started with. Call it once the changes
	 * are visible to a new read of the source and before {@link notifyExternalChange}, which the
	 * host owes the source and each returned view: the mark itself fires no watch. The mark is not
	 * stored. See `docs/mv-ingestion.md` § Marking a view behind its sources.
	 *
	 * @returns every view now behind because of this call, the named one first, whether or not it
	 *   was behind already.
	 * @throws QuereusError when the name is not a materialized view.
	 */
	public markMaterializedViewBehind(schemaName: string, name: string): Array<{ schemaName: string; name: string }> {
		this.checkOpen();
		const mv = this.schemaManager.getMaintainedTableOrFail(schemaName, name);
		return this.materializedViewManager.markMaterializedViewBehind(mv)
			.map(view => ({ schemaName: view.schemaName, name: view.name }));
	}

	/** @internal {@link markMaterializedViewBehind} for a caller that holds the record. */
	public _markMaterializedViewBehind(mv: MaintainedTableSchema): void {
		this.materializedViewManager.markMaterializedViewBehind(mv);
	}

	/** @internal See `MaterializedViewManager.settleBehindMark`. */
	public _settleBehindMark(mv: MaintainedTableSchema, noted: number | undefined): boolean {
		return this.materializedViewManager.settleBehindMark(mv, noted);
	}

	/** @internal The first source of `mv` that is itself a view behind its sources. */
	public _behindSourceOf(mv: MaintainedTableSchema): MaintainedTableSchema | undefined {
		return this.materializedViewManager.behindSourceOf(mv);
	}

	/** @internal See `TransactionManager.openTransactionId`. */
	public _openTransactionId(): number | undefined {
		return this.transactionManager.openTransactionId();
	}

	/** @internal Compile + register an MV for row-time write-through maintenance.
	 *  Throws on a body that is not row-time maintainable (the mandatory create-time gate).
	 *  Returns `true` when a body function now resolves to a different registration than the
	 *  one that produced the backing's rows — the MV was marked stale, and a caller that
	 *  clears `derivation.stale` afterwards must not. */
	public registerMaterializedView(mv: MaintainedTableSchema, options?: RegisterMaterializedViewOptions): boolean {
		return this.materializedViewManager.registerMaterializedView(mv, options);
	}

	/**
	 * True when the engine is keeping the maintained table `schemaName.tableName` equal to its
	 * body in this Database right now: the table is declared here, its derivation is attached,
	 * and it is neither stale nor behind its sources — so every write to its sources is maintained
	 * into it. False for a table that is not maintained, not declared in this session yet, stale (a
	 * source change released its maintenance), or marked by {@link markMaterializedViewBehind};
	 * `refresh` restores the last two.
	 *
	 * For backing-host modules that keep a derivation stamp: a write to a source or to the
	 * backing while this is false means the stored rows may no longer equal the body, so the
	 * module voids the stored stamp at that commit (docs/mv-backing-host.md § Derivation
	 * stamp). The engine marks a table stale before the write that caused it reaches the
	 * module, so asking at commit time sees the stale state.
	 */
	public isMaintenanceLive(schemaName: string, tableName: string): boolean {
		return this.materializedViewManager.isMaintenanceLive(schemaName, tableName);
	}

	/** @internal Detach an MV's row-time maintenance plan (DROP path). */
	public unregisterMaterializedView(schemaName: string, name: string): void {
		this.materializedViewManager.unregisterMaterializedView(schemaName, name);
	}

	/** @internal Release the materialized-view maintenance tied to a schema
	 *  `SchemaManager.removeSchema` just removed: its maintained tables' plans, staleness of
	 *  maintained tables elsewhere that read it, validators that named its tables. */
	public releaseSchemaMaintenance(schemaName: string): void {
		this.materializedViewManager.releaseSchema(schemaName);
	}

	/** @internal Force-mark an MV stale: detach its row-time plan and invalidate cached
	 *  backing reads so the next reference re-hits the build-time stale guard
	 *  (ALTER … RENAME propagation failure path). */
	public markMaterializedViewStale(mv: MaintainedTableSchema): void {
		this.materializedViewManager.markMaterializedViewStale(mv);
	}

	/** @internal See `MaterializedViewManager.markStaleIfUndone`. */
	public _markStaleIfUndone(mv: MaintainedTableSchema, rowsCommitted = false): void {
		this.materializedViewManager.markStaleIfUndone(mv, rowsCommitted);
	}

	/** @internal Run `action` if the open transaction's work so far is undone (rollback,
	 *  failed commit, or a `rollback to savepoint` covering it); a commit drops it. For
	 *  catalog state that describes rows a rollback restores. See
	 *  `TransactionManager.onUndo`. */
	public _onTransactionUndo(action: () => void): void {
		this.transactionManager.onUndo(action);
	}

	/** @internal Parent-side referential enforcement over a whole-table writer's realized
	 *  diff (attach reconcile, refresh rebuild): RESTRICT walk then declared actions, or with
	 *  `foreign_keys` off the marks. Call after the writer's bulk constraint scan and before
	 *  anything commits early, so a failure still undoes the write. See
	 *  `database-materialized-views.ts` § enforceParentSideActions. */
	public async _enforceParentSideActions(schemaName: string, name: string, changes: readonly BackingRowChange[]): Promise<void> {
		await this.materializedViewManager.enforceParentSideActions(schemaName, name, changes);
	}

	/** @internal Send a whole-table writer's realized diff through the rest of the pipeline
	 *  every other maintained write takes: change-log recording and the cascade to maintained
	 *  tables built on this one. The writer has already run {@link _enforceParentSideActions}
	 *  over it. Call once the table's row-time plan is registered for its final record. See
	 *  `database-materialized-views.ts` § propagateBulkWriteChanges. */
	public async _propagateBulkWriteChanges(mv: MaintainedTableSchema, changes: readonly BackingRowChange[]): Promise<void> {
		await this.materializedViewManager.propagateBulkWriteChanges(mv, changes);
	}

	/**
	 * Refresh every maintained table (materialized view) in source-dependency
	 * order, bringing each backing current with its sources. The convergence
	 * point after a wholesale external load (e.g. a sync snapshot bootstrap) that
	 * deferred row-time maintenance. Each MV is refreshed through the same
	 * full-rebuild path as `refresh materialized view` (stale revalidation, shape
	 * re-derivation/reshape, row-time re-registration, `stale` and behind cleared), so a
	 * bounded-delta MV is full-rebuilt here too — convergence does not depend on
	 * delta replay, and the full rebuild re-reads the complete source through the
	 * vtab regardless of how its rows arrived (out-of-band direct-storage writes
	 * included). MV-over-MV chains converge base-first: a base MV's refresh commits
	 * before a dependent's body re-reads it. A dependent that is still live is
	 * brought current by its base's refresh (the refresh cascades its diff), so its
	 * own refresh then changes nothing.
	 *
	 * NOT atomic across the sweep — the whole sweep is deliberately NOT wrapped in
	 * one explicit transaction, which would hold every MV's rebuilt rows pending at
	 * once. Each MV ensures/commits its own implicit transaction exactly as the
	 * single-MV `refresh` does, so a failure partway leaves earlier MVs converged;
	 * the caller (snapshot bootstrap) retries the whole load idempotently.
	 *
	 * An engine convergence primitive, NOT a SQL statement: the
	 * `ddl_transaction_policy = 'strict'` gate that refuses `refresh materialized
	 * view` inside an explicit transaction does not apply here. A caller that opens
	 * its own `begin` around the sweep runs every refresh inside it, so its commit or
	 * rollback decides them all (a reshaping refresh's rows aside, which commit early).
	 * With `outsideTransaction` the sweep instead waits until no transaction is open, and
	 * lists the views then, since the transaction can have created or dropped one.
	 *
	 * Serialized via the exec mutex like any statement — do NOT call from within
	 * statement execution or a vtab callback (deadlock; same constraint as
	 * `refresh materialized view` itself). Returns the refreshed MV identifiers
	 * (for coarse watch notification); `[]` when there are no maintained tables (without
	 * `outsideTransaction`, taking no mutex and starting no transaction). A view left
	 * out of the result was skipped, because {@link markMaterializedViewBehind} marked
	 * one of its sources again during the sweep; it stays behind and keeps reading
	 * through its body. See `docs/mv-ingestion.md` § Converging all materialized views.
	 */
	public async refreshAllMaterializedViews(options?: OutsideTransactionOptions): Promise<Array<{ schemaName: string; name: string }>> {
		this.checkOpen();
		if (options?.outsideTransaction) {
			return await this._withMutex(
				() => this.refreshInOrder(this.materializedViewManager.materializedViewRefreshOrder()), true);
		}
		// Build the order BEFORE the mutex: it only reads catalog/plan state, and an
		// empty catalog must take no mutex and start no transaction.
		const order = this.materializedViewManager.materializedViewRefreshOrder();
		if (order.length === 0) return [];
		return await this._withMutex(() => this.refreshInOrder(order));
	}

	/**
	 * The sweep of {@link refreshAllMaterializedViews}; the caller holds the execution mutex.
	 * Per-MV implicit-transaction scope mirrors `exec`'s per-statement boundary: each refresh
	 * commits independently, so a mid-sweep failure leaves the already-refreshed MVs converged
	 * rather than rolling them back.
	 */
	private async refreshInOrder(order: readonly MaintainedTableSchema[]): Promise<Array<{ schemaName: string; name: string }>> {
		const refreshed: Array<{ schemaName: string; name: string }> = [];
		for (const mv of order) {
			await this.inImplicitTransaction(async () => {
				const behindSource = this._behindSourceOf(mv);
				if (behindSource) {
					log('Convergence sweep skipped %s.%s: its source %s.%s was marked behind again during the sweep',
						mv.schemaName, mv.name, behindSource.schemaName, behindSource.name);
				} else {
					const live = await refreshMaintainedTable(this, mv);
					refreshed.push({ schemaName: live.schemaName, name: live.name });
				}
			});
		}
		return refreshed;
	}

	/** @internal Cheap synchronous guard for the per-row DML maintenance hook: true
	 *  iff a `row-time` covering structure reads `sourceBase` (lowercased or raw
	 *  `schema.table`). Lets a hot write path skip the maintenance call entirely when
	 *  no row-time MV depends on the written table. */
	public _hasRowTimeCoveringStructures(sourceBase: string): boolean {
		return this.materializedViewManager.hasRowTimePlanFor(sourceBase);
	}

	/** @internal Synchronously maintain every `row-time` covering structure on
	 *  `sourceBase` for one source row-write, before the writing statement observes
	 *  its own effects. Drives a per-row backing delta through the backing table's
	 *  coordinated transactional connection (reads-own-writes within the txn;
	 *  committed/rolled-back in lockstep with the source write). See
	 *  `database-materialized-views.ts` § row-time write-through.
	 *
	 *  `cache` is the optional per-statement {@link BackingConnectionCache} the DML
	 *  generator threads in so the backing-connection resolution is amortized over the
	 *  whole statement (one scan per backing, not one per source row). The cold
	 *  eviction callers (memory `checkUniqueViaMaterializedView`, store-table-constraints.ts) omit
	 *  it and re-resolve the same connection deterministically — the `DatabaseInternal`
	 *  surface deliberately exposes only the two-arg form (a host reporting writes from
	 *  OUTSIDE a statement uses the batch-amortized {@link ingestExternalRowChanges}
	 *  seam instead).
	 *
	 *  `deferred` is the optional per-statement deferred-rebuild set (a `'full-rebuild'`
	 *  plan is marked dirty in it, no per-row apply) and `residualBatch` the optional
	 *  per-statement residual key batch (the residual arms accumulate their deduped
	 *  affected binding keys into it, no per-row recompute); both drain once at the
	 *  end-of-statement {@link _flushDeferredMaintenance}. The DML generator owns them;
	 *  cold callers omit them (and only ever name inverse-projection MVs — the one
	 *  per-row-immediate arm — so the inline per-change fallback is at worst a safe,
	 *  unamortized apply). */
	public async _maintainRowTimeCoveringStructures(
		sourceBase: string,
		change: BackingRowChange,
		cache?: BackingConnectionCache,
		deferred?: Set<string>,
		residualBatch?: ResidualKeyBatch,
	): Promise<void> {
		await this.materializedViewManager.maintainRowTime(sourceBase, change, cache, deferred, residualBatch);
	}

	/** @internal Drain the per-statement deferred maintenance at the end-of-statement
	 *  boundary: recompute every accumulated residual key once per distinct key, rebuild
	 *  every dirtied full-rebuild covering MV exactly once, and cascade each delta onward
	 *  (MV-over-MV). The DML generator calls this after the row loop and before releasing
	 *  the statement-atomicity savepoint, so a failed recompute/rebuild rolls the whole
	 *  statement back. `cache` is the same per-statement {@link BackingConnectionCache}
	 *  the row loop used. See `database-materialized-views.ts` § flushDeferredMaintenance. */
	public async _flushDeferredMaintenance(
		deferred: Set<string>,
		residualBatch: ResidualKeyBatch,
		cache?: BackingConnectionCache,
	): Promise<void> {
		await this.materializedViewManager.flushDeferredMaintenance(deferred, residualBatch, cache);
	}

	/** @internal Resolve the linked, `row-time`, enforcement-ready covering MV for a
	 *  UNIQUE constraint on `schema.table`, or `undefined`. Synchronous (a map lookup
	 *  plus name/staleness checks) with an O(1) negative fast path, so the UNIQUE-check
	 *  path can consult it without async overhead. When it returns an MV, conflict
	 *  resolution routes through the covering MV's backing table (in preference to the
	 *  auto-index) — see `docs/mv-constraints.md` § Covering structures. */
	public _findRowTimeCoveringStructure(
		schemaName: string,
		tableName: string,
		uc: UniqueConstraintSchema,
	): MaintainedTableSchema | undefined {
		return this.materializedViewManager.findRowTimeCoveringStructure(schemaName, tableName, uc);
	}

	/** @internal Point-look up a row-time covering MV's backing table for rows whose
	 *  backing columns equal `newRow`'s UNIQUE values, returning the conflicting
	 *  **source** PK(s) (excluding `newSourcePk`, the row being written). Reads-own-writes
	 *  through the backing table's coordinated connection. The caller validates each
	 *  candidate against its live source row and applies IGNORE/ABORT/REPLACE. */
	public async _lookupCoveringConflicts(
		mv: MaintainedTableSchema,
		uc: UniqueConstraintSchema,
		newRow: Row,
		newSourcePk: readonly SqlValue[],
	): Promise<Array<{ pk: SqlValue[]; row?: Row }>> {
		return this.materializedViewManager.lookupCoveringConflicts(mv, uc, newRow, newSourcePk);
	}

	/** @internal Invalidate cached assertion plan (called on DROP ASSERTION) */
	public invalidateAssertionCache(schemaName: string, name: string): void {
		this.assertionEvaluator.invalidateAssertion(schemaName, name);
	}
}

