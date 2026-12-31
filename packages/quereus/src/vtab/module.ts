import type { Database } from '../core/database.js'; // Assuming Database class exists
import type { VirtualTable } from './table.js';

import type { ColumnDef, Expression, TableConstraint } from '../parser/ast.js'; // <-- Add parser AST import
import type { TableSchema, IndexSchema } from '../schema/table.js'; // Add import for TableSchema and IndexSchema
import type { BestAccessPlanRequest, BestAccessPlanResult } from './best-access-plan.js';
import type { PlanNode } from '../planner/nodes/plan-node.js';
import type { ModuleCapabilities } from './capabilities.js';
import type { ModuleCostProfile } from './cost-profile.js';
import type { MappingAdvertisement } from './mapping-advertisement.js';
import type { BackingHost } from './backing-host.js';
import type { ContentStore } from './content-store.js';
import type { Schema } from '../schema/schema.js';
import type { ViewSchema } from '../schema/view.js';
import type { IntegrityAssertionSchema } from '../schema/assertion.js';
import type { LensDeploymentSnapshot } from '../schema/lens.js';
import type { Row, SqlValue } from '../common/types.js';
import type { RestorableRowStates } from './rollback-states.js';

/**
 * A module's own answer to "how many rows does this table hold right now?" — see
 * {@link VirtualTableModule.getRowCount}.
 */
export interface ModuleRowCount {
	/** Rows a read issued now by the asking database would see; a non-negative integer. */
	readonly rows: number;
	/**
	 * True only for a count the module maintains on every write path. Anything sampled,
	 * cached from elsewhere, or otherwise estimated is `false`.
	 */
	readonly exact: boolean;
}

/**
 * Base interface for module-specific configuration passed to create/connect.
 * Modules should define their own interface extending this if they need options.
 */
export interface BaseModuleConfig {
	/** When true, the module should provide read-only access to the committed (pre-transaction) state */
	_readCommitted?: boolean;
}

/**
 * Declares whether a virtual table module tolerates concurrent calls on a
 * single connection. Consulted by parallel runtime consumers (e.g. fan-out
 * lookup joins) to decide whether sibling branches may share a connection
 * or must serialize.
 *
 * - `'serial'` — runtime must serialize vtab calls per connection. Safe
 *   default for any module that has not been audited; defeats parallelism
 *   for that module.
 * - `'reentrant-reads'` — concurrent `query()` calls on a single
 *   connection are safe; writes (`update()`, savepoint ops, etc.) still
 *   serialize.
 * - `'fully-reentrant'` — no constraint; any operation is safe to
 *   interleave with any other on the same connection.
 */
export type VtabConcurrencyMode = 'serial' | 'reentrant-reads' | 'fully-reentrant';

/**
 * A re-callable row stream: each call returns a fresh stream (a single ALTER may validate more
 * than once). The shape of every stream a wrapper module hands down in {@link IssuerRowSources}.
 */
export type EffectiveRowSource = () => AsyncIterable<Row>;

/**
 * The rows a row-validating DDL (`create unique index`, `add constraint … unique`, `alter column
 * … set collate` / `set data type` / `set not null`) must judge on behalf of the connection
 * issuing it, supplied by a wrapper module (today: the isolation layer) that stages that
 * connection's writes outside the target module, where the target module cannot reach them.
 * See docs/module-authoring-transactions.md § When the pending rows live outside your module.
 *
 * A bundle rather than two optional parameters so a wrapper cannot hand down the effective rows
 * and forget the rollback states: the type makes both halves mandatory. Omitted by the engine's
 * own emitters, which leaves each module on its own effective rows and its own rollback states.
 */
export interface IssuerRowSources {
	/**
	 * The rows the issuing transaction can SEE now — committed rows merged with its own
	 * uncommitted writes. The ONLY set the module may judge row CONTENT against for the
	 * statement's legality: a violation here is `CONSTRAINT` (or `MISMATCH` for an unconvertible
	 * value). A duplicate that exists only in the module's own committed data is NOT a
	 * constraint violation — see {@link savepoints} for what it is instead. Physical structures
	 * are still built from the module's own rows; an index entry with no live row behind it is
	 * harmless, because every reader resolves an entry back to its live row and drops it if the
	 * row is gone.
	 */
	readonly effective: EffectiveRowSource;
	/**
	 * The rows the issuing transaction would see after `rollback to` each open savepoint taken
	 * before this DDL, oldest first. Each is judged on its own, with the same check the
	 * effective rows get; a violation refuses with `BUSY` and "commit the pending writes first"
	 * (`rolledBackRowsWouldViolate`), because DDL survives a rollback while the rows it was judged
	 * against do not. A released savepoint cannot be rolled back to and is not listed. The
	 * whole-transaction rollback state is not listed either: it is the receiving module's own
	 * committed rows, which it holds and must judge the same way itself.
	 *
	 * Judged AS-IS for `set not null`: the module's NULL → DEFAULT backfill rewrites its own
	 * rows, never a wrapper's frames, so a NULL in one of these refuses even when a DEFAULT would
	 * fill the module's committed NULLs. (A `set data type` conversion is applied to every state
	 * before judging — an unconvertible value refuses either way.)
	 */
	readonly savepoints: readonly EffectiveRowSource[];
}

/**
 * Assessment result from a module's supports() method indicating
 * whether it can execute a plan subtree and at what cost.
 */
export interface SupportAssessment {
	/** Estimated cost comparable to local evaluation cost */
	cost: number;
	/** Optional context data persisted for the emitter */
	ctx?: unknown;
}

/**
 * Interface defining the methods for a virtual table module implementation.
 * The module primarily acts as a factory for connection-specific VirtualTable instances.
 *
 * **Row representation obligation.** Every cell of every row a table of this module yields
 * from `query()` must already be in the JavaScript form its DECLARED column type calls for
 * — the engine does not coerce read rows, because doing so would cost per row on every
 * scan for no gain on a conforming module. Concretely (full rules in `docs/types.md`
 * § Physical representation):
 *
 * - a whole number is a JS `number` while its magnitude stays inside the safe-integer
 *   range (|v| ≤ 2^53 − 1) and a `bigint` only outside it — one form per value, both
 *   directions. `BigInt(x)` around a small integer is the common way to get this wrong;
 *   `canonicalizeInteger` / `canonicalizeSqlValue` (`util/numeric-canonical.ts`) are
 *   exported to get it right;
 * - an INTEGER or TIMESTAMP column holds `number`/`bigint` by that rule, REAL holds
 *   `number`, TEXT and the string temporals (DATE/TIME/DATETIME/TIMESPAN) hold `string`,
 *   BLOB holds `Uint8Array`, BOOLEAN holds `boolean`, JSON holds a native object/array or
 *   a JSON scalar. `null` is always allowed here — nullability is enforced separately;
 * - an `ANY` column is bound by the numeric rule only.
 *
 * This is a contract, not a capability: there is no flag to declare it and no alternate
 * code path for a module that does not honor it. A module that returns a non-conforming
 * value produces answers that are right today and subtly wrong under a later
 * representation-sensitive change. Verify with `QUEREUS_REPR_STRICT=1`, which checks every
 * scanned row against the declared column types and throws naming the module, table,
 * column and type (`runtime/strict-representation.ts`). The same obligation applies to the
 * rows a module reports back from `update()`.
 *
 * **Wrapper modules.** Many optional members below are negotiated by PRESENCE: the engine
 * reads a defined hook as "this module supports that operation", and several sites branch on
 * presence without ever calling the hook (`assertModuleCanRebuild`, `refuseCertainRebuild`,
 * the `ADD CONSTRAINT` pre-flight, `stale-catalog-guard.ts`, materialized-view maintenance),
 * so nothing the hook does at call time can correct a wrong answer. A module that WRAPS
 * another must therefore expose each such hook only when the wrapped module has it — unless
 * the wrapper does work of its own in that hook, in which case the hook must behave, for a
 * wrapped module that lacks it, exactly as the engine does when the hook is absent. **A
 * wrapper must never accept an operation by doing nothing.** The invariant is parity: for
 * every schema-change statement, a module behind the wrapper gives the same accept-or-refuse
 * outcome, the same error code and text, and the same resulting catalog as that module
 * registered directly. `WRAPPER_HOOK_POLICY` in `@quereus/isolation`
 * (`packages/quereus-isolation/src/hook-policy.ts`) is the worked example — one declared
 * classification per optional member of this interface, with a test that holds the code to
 * it. See `docs/module-capabilities.md` § Recommended capability-negotiation pattern.
 *
 * @template TTable The specific type of VirtualTable managed by this module.
 * @template TConfig The type defining module-specific configuration options.
 */
export interface VirtualTableModule<
	TTable extends VirtualTable,
	TConfig extends BaseModuleConfig = BaseModuleConfig
> {

	/**
	 * Declares whether the runtime may issue concurrent calls (query, update,
	 * connect, …) against tables owned by this module while another call is
	 * already in flight on the same connection. Read by `ParallelDriver`
	 * consumers (e.g. FanOutLookupJoin) to decide whether sibling branches
	 * may share a connection or must serialize.
	 *
	 * - `'serial'` (default) — runtime serializes vtab calls per connection.
	 *   Safe for any module that has not been audited; defeats parallelism
	 *   for that module.
	 * - `'reentrant-reads'` — concurrent `query()` calls on a single
	 *   connection are safe; writes (`update()`, savepoint ops, etc.)
	 *   continue to serialize.
	 * - `'fully-reentrant'` — no constraint; any operation is safe to
	 *   interleave with any other on the same connection.
	 *
	 * Omit to inherit `'serial'`.
	 */
	readonly concurrencyMode?: VtabConcurrencyMode;

	/**
	 * Optional hint: what reading this module's tables costs — first-row and
	 * per-row wall-clock latency (see {@link ModuleCostProfile}). Omit (every
	 * field reads as 0) for in-process storage.
	 *
	 * Pick the `COST_PRESETS` entry for the category of storage the module sits
	 * on — memory, local disk, browser storage, network, distributed — and spread
	 * it to override a field you have measured:
	 * `readonly costProfile = { ...COST_PRESETS.network, perRowLatencyMs: 0.02 }`.
	 * Presets are categories, not measurements; never invent a precise number.
	 *
	 * Resolved by `resolveModuleCostProfile` (a negative or non-finite field reads
	 * as 0, with one warning at registration) and lifted onto the leaf's physical
	 * properties by `TableReferenceNode.computePhysical`. A heuristic only;
	 * correctness must never depend on it.
	 */
	readonly costProfile?: ModuleCostProfile;

	/**
	 * Declares whether a `query()` iterator opened against a table of this module
	 * sees a STABLE snapshot even if `update()` mutates the same table mid-scan —
	 * i.e. the module is immune to the physical Halloween hazard where a predicate
	 * `DELETE`/`UPDATE` mutates the very structure its own source scan cursor is
	 * still walking.
	 *
	 * The DML executor consults this to decide whether a predicate DELETE/UPDATE
	 * may stream (pull one source row, apply the mutation inline, pull the next
	 * from the same live cursor) or must first fully drain the source match set
	 * into a buffer before applying any write:
	 *
	 * - `true` — the module snapshots reads (e.g. onto an immutable layer), so the
	 *   scan cursor never observes the concurrent write. The executor STREAMS,
	 *   avoiding the O(match-set) buffering spike.
	 * - `false` / omitted (**default**) — the module's scan cursor may cache a path
	 *   into a shared structure that a mid-scan write invalidates (a plain b-tree
	 *   cursor). The executor DRAINS the match set before mutating, so the cursor
	 *   is closed before the first write.
	 *
	 * The promise covers scans already OPEN when the write happens. A scan opened later
	 * (a correlated subquery's, or a join input reopened per outer row) sees the
	 * statement's writes, as reads in a transaction must. The UPDATE/DELETE emitters
	 * read ahead for plans that can open one (`runtime/emit/dml-read-phase.ts`), so a
	 * module need not account for it.
	 *
	 * The false default is **correctness-first**: any durable / third-party store
	 * is safe out of the box (it buffers) and opts into streaming only after it can
	 * prove per-scan snapshot isolation. See `docs/runtime-dml.md` § "DML executor:
	 * read/write phase separation".
	 */
	readonly scanSnapshotIsolation?: boolean;

	/**
	 * Declares that a connection opened with the `_readCommitted` connect option
	 * serves a STABLE, self-consistent snapshot of committed state for the life of
	 * the scan — see `docs/module-authoring.md` § "Committed-Snapshot Reads
	 * (`_readCommitted`)" for the full obligation an out-of-tree module takes on.
	 *
	 * In one sentence: such a connection must serve a state that is consistent as
	 * of some commit boundary at or before the moment the read began, and must keep
	 * serving that same state for the whole scan — across another connection's
	 * commit landing mid-iteration, across concurrent DDL on that table, and across
	 * index-driven access paths (an index-driven plan and a full scan of the same
	 * connection must agree).
	 *
	 * **The pinned state must be re-taken per scan.** "At or before the read began"
	 * is an upper bound only; the matching lower bound is that a committed read
	 * beginning after a commit has landed must observe it, so a committed read is
	 * never staler than an ordinary read taken at the same instant. A connection
	 * that captures one state and serves it across statements does NOT meet this
	 * declaration, however coherent each individual scan looks.
	 *
	 * Omit (default `false`) to decline the engine's concurrent committed-read
	 * path; reads against this module then keep taking today's serialized path.
	 * Declining is not a defect — `_readCommitted` on its own still means only
	 * "do not show me the writer's staged rows", which is a weaker promise and is
	 * all several out-of-tree modules implement.
	 *
	 * **Orthogonal to {@link concurrencyMode}.** That enum answers "may the runtime
	 * issue concurrent calls on ONE connection?"; the committed-read path opens its
	 * own separate connection, so intra-connection reentrancy is not what is at
	 * stake. What is at stake is whether the module's shared, cross-connection
	 * state tears while a commit publishes. A `'fully-reentrant'` module can still
	 * publish commits incrementally, so reusing that enum would over-promise.
	 *
	 * **Also distinct from {@link scanSnapshotIsolation} above**, despite the shared
	 * word: that one is about ONE connection's own scan surviving ITS OWN writes
	 * (the Halloween case, which the DML executor resolves by buffering). This one is
	 * about a read connection surviving ANOTHER connection's commit. A module can
	 * hold either without the other.
	 */
	readonly readCommittedSnapshot?: boolean;

	/**
	 * Creates the persistent definition of a virtual table.
	 * Called by CREATE VIRTUAL TABLE to define schema and initialize storage.
	 *
	 * This method is async to allow modules to perform storage initialization
	 * (e.g., creating IndexedDB object stores) before returning. This ensures
	 * the table's storage is ready before any schema change events are processed.
	 *
	 * @param db The database connection
	 * @param tableSchema The schema definition for the table being created
	 * @returns Promise resolving to the new VirtualTable instance
	 * @throws QuereusError on failure
	 */
	create(
		db: Database,
		tableSchema: TableSchema,
	): Promise<TTable>;

	/**
	 * Optional. Creates a materialized-view BACKING table, preferred by
	 * {@link SchemaManager.createBackingTable} over {@link create} when present
	 * (`createBacking?.() ?? create()`). Presence is the capability (mirrors
	 * {@link getBackingHost?}): a durable-backing module routes the backing into
	 * its durable store here instead of building an ordinary relational table, so
	 * the subsequent {@link getBackingHost} resolves a real host. Same
	 * signature/contract as {@link create}; omit ⇒ backings go through
	 * {@link create} (today's behavior).
	 */
	createBacking?(
		db: Database,
		tableSchema: TableSchema,
	): Promise<TTable>;

	/**
	 * Optional. The pure schema→schema normalization this module applies to a table
	 * schema it is about to CREATE, exposed so the engine can ask "what would this
	 * schema become?" WITHOUT creating anything.
	 *
	 * Must be deterministic and side-effect free, and must not add, remove, reorder,
	 * or rename columns — only adjust per-column attributes the module owns
	 * physically (the store module's implicit text primary-key collation, today).
	 * Absent ⇒ the module creates schemas verbatim.
	 *
	 * A module implementing this MUST route its own {@link create} through it, so the
	 * rewrite has exactly one owner and the engine's probe and the real create can
	 * never diverge. The engine calls it on a PROBE schema (columns + PK + vtabArgs,
	 * no module state), outside any create, to compare a persisted table against the
	 * shape a fresh create would produce, for a materialized view's backing and for a table
	 * under `apply schema` — see `normalizeColumnsForCreate` in
	 * `schema/create-normalization.ts` and docs/module-authoring.md.
	 */
	normalizeCreateSchema?(tableSchema: TableSchema): TableSchema;

	/**
	 * Connects to an existing virtual table definition.
	 * Called when the schema is loaded or a connection needs to interact with the table.
	 *
	 * This method is async to allow modules to perform async initialization when connecting
	 * to existing tables (e.g., opening IndexedDB transactions, loading metadata).
	 *
	 * @param db The database connection
	 * @param pAux Client data passed during module registration
	 * @param moduleName The name the module was registered with
	 * @param schemaName The name of the database schema
	 * @param tableName The name of the virtual table to connect to
	 * @param options Module-specific configuration options from the original CREATE VIRTUAL TABLE
	 * @param tableSchema Optional table schema when connecting during import (columns, PK, etc.)
	 * @returns Promise resolving to the connection-specific VirtualTable instance. During an import,
	 *   the constraints its `tableSchema` marks unverified are registered as such.
	 * @throws QuereusError on failure
	 */
	connect(
		db: Database,
		pAux: unknown,
		moduleName: string,
		schemaName: string,
		tableName: string,
		options: TConfig,
		tableSchema?: TableSchema
	): Promise<TTable>;

	/**
	 * Determines if this module can execute a plan subtree starting at the given node.
	 * Used for query push-down to virtual table modules that support arbitrary queries.
	 *
	 * @param node The root node of the subtree to evaluate
	 * @returns Assessment with cost and optional context, or undefined if not supported
	 */
	supports?(
		node: PlanNode
	): SupportAssessment | undefined;

	/**
	 * Modern, type-safe access planning interface.
	 * Preferred over xBestIndex for new implementations.
	 *
	 * @param db The database connection
	 * @param tableInfo The schema information for the table being planned
	 * @param request Planning request with constraints and requirements
	 * @returns Access plan result describing the chosen strategy
	 */
	getBestAccessPlan?(
		db: Database,
		tableInfo: TableSchema,
		request: BestAccessPlanRequest
	): BestAccessPlanResult;

	/**
	 * The table's current row count, asked by the planner while it plans — so a module
	 * that already keeps a count can size its tables without `ANALYZE`. Module-level, like
	 * {@link getBestAccessPlan}, because planning holds no connected table instance.
	 *
	 * Contract:
	 * - answer only from memory, in constant time, or return `undefined` (decline) — never
	 *   start I/O; planning is synchronous and performs none;
	 * - `rows` is the count a read issued now by `db` would see — a module that buffers its
	 *   own transaction's writes includes them;
	 * - `exact: true` only for a count maintained on every write path (see {@link ModuleRowCount});
	 * - a hint: correctness never depends on it. A throw or a malformed answer is logged
	 *   and treated as a decline.
	 *
	 * An exact count outranks the observed row-count overlay and the `ANALYZE` count; an
	 * approximate one outranks only the `ANALYZE` count (`plannedRowCount` in
	 * `planner/stats/table-cardinality.ts`). Only the row count is overridden — column
	 * statistics still come from the catalog. Not consulted by {@link VirtualTable.getStatistics},
	 * which needs a connected instance and may be asynchronous.
	 *
	 * @param db The database planning the query
	 * @param table The schema of the table being planned
	 * @returns The count, or `undefined` when the module has none in memory
	 */
	getRowCount?(db: Database, table: TableSchema): ModuleRowCount | undefined;

	/**
	 * Destroys the underlying persistent representation of the virtual table.
	 * Called by DROP TABLE.
	 *
	 * @param db The database connection
	 * @param pAux Client data passed during module registration
	 * @param moduleName The name the module was registered with
	 * @param schemaName The name of the database schema
	 * @param tableName The name of the virtual table being destroyed
	 * @throws QuereusError on failure
	 */
	destroy(
		db: Database,
		pAux: unknown,
		moduleName: string,
		schemaName: string,
		tableName: string
	): Promise<void>;

	/**
	 * Creates an index on a virtual table.
	 * Called by CREATE INDEX.
	 *
	 * @param db The database connection
	 * @param schemaName The name of the database schema
	 * @param tableName The name of the virtual table
	 * @param indexSchema The schema definition for the index being created
	 * @param rows Optional {@link IssuerRowSources}. When supplied, the UNIQUE duplicate check
	 *   MUST judge `rows.effective` instead of the module's own rows for `CONSTRAINT`, and the
	 *   module's own committed rows plus each of `rows.savepoints` for `BUSY`.
	 * @throws QuereusError on failure
	 */
	createIndex?(
		db: Database,
		schemaName: string,
		tableName: string,
		indexSchema: IndexSchema,
		rows?: IssuerRowSources,
	): Promise<void>;

	/**
	 * Drops an index from a virtual table.
	 * Called by DROP INDEX.
	 *
	 * @param db The database connection
	 * @param schemaName The name of the database schema
	 * @param tableName The name of the virtual table that owns the index
	 * @param indexName The name of the index to drop
	 * @throws QuereusError on failure
	 */
	dropIndex?(
		db: Database,
		schemaName: string,
		tableName: string,
		indexName: string
	): Promise<void>;

	/**
	 * Returns capability flags for this module.
	 * Used for runtime capability discovery.
	 */
	getCapabilities?(): ModuleCapabilities;

	/**
	 * Optional. Returns the logical→basis decompositions this module recognizes
	 * over the given basis schema (see {@link MappingAdvertisement}). A dedicated
	 * module (columnar/EAV/nd-tree) synthesizes them from its own knowledge; a
	 * generic module (memory/store) delegates to the shared tag builder
	 * (`buildAdvertisementsFromTags`) over its tables' reserved
	 * `quereus.lens.decomp.*` tags. Consulted by the lens compiler's resolver
	 * (`schema/lens-compiler.ts`). Omit ⇒ name-match only (today's behavior).
	 *
	 * The method is **module-level given the basis schema** (not per-table): a
	 * module spans many tables and a decomposition spans many relations, so it
	 * returns every decomposition it recognizes and the resolver indexes them.
	 * Presence of the method is the capability — no `ModuleCapabilities` flag.
	 */
	getMappingAdvertisements?(
		db: Database,
		basisSchema: Schema,
	): readonly MappingAdvertisement[];

	/**
	 * Optional. Returns the privileged backing-host surface for a table this
	 * module owns, or undefined when the table is unknown to it. Presence of
	 * the method is the capability (mirrors getMappingAdvertisements): a module
	 * implementing it may host materialized-view backing tables. See
	 * vtab/backing-host.ts for the semantic and cost contract.
	 */
	getBackingHost?(db: Database, schemaName: string, tableName: string): BackingHost | undefined;

	/**
	 * Optional. The content store that keeps, outside the rows, the content referenced by
	 * `tableName`'s columns of a reference type (`LogicalType.contentReference`), or undefined
	 * when this table has none. Presence of the method is the capability, read by value
	 * (`typeof module.getContentStore === 'function'`). A module that wraps another exposes it
	 * exactly when the wrapped module has it.
	 * A column of a reference type can be declared only on a table whose module has this method
	 * (see docs/module-content-store.md § Where a reference column may be declared).
	 *
	 * Synchronous: return the store without doing I/O. Every `ContentStore` method is already
	 * asynchronous, so a module that resolves a table's storage lazily returns a store whose
	 * methods await that resolution.
	 *
	 * The store belongs to the table, because a reference means something only where its bytes
	 * are kept: two tables on two networks have two stores. Called by `Table.getContentStore()`,
	 * outside any statement and without the execution mutex, any number of times; returning a new
	 * object each time is fine. Neither this method nor the store's methods may run SQL on `db`:
	 * a host may call them while a statement of its own is executing.
	 * See docs/module-content-store.md.
	 */
	getContentStore?(db: Database, schemaName: string, tableName: string): ContentStore | undefined;

	/**
	 * Optional. Materialize a durable backing for an ALREADY-EXISTING ordinary
	 * table that is being attached as maintained (`alter table … set maintained
	 * as <body>` / `create table … maintained`), BEFORE the attach reconcile
	 * resolves the table's backing host via {@link getBackingHost}. A module whose
	 * `getBackingHost` resolves over a SEPARATE durable store (not the live table's
	 * own storage) needs this seam because the engine's attach core only RESOLVES
	 * (never creates) the host on the non-reshape path, so the store must exist by
	 * the time `resolveBackingHost` runs.
	 *
	 * `backingSchema` is the (possibly reshaped) live schema the store must be
	 * sized to — call it AFTER the reshape `preReconcileOps` and `schema.addTable`.
	 * Idempotent: a re-attach over an already-maintained table reuses the existing
	 * store. No-op for modules whose `getBackingHost` already resolves over the
	 * live table (e.g. memory) — they omit the method entirely, so the optional
	 * call is a pure no-op. Omit ⇒ the engine resolves the host as-is (today's
	 * behavior).
	 *
	 * **Late-backing seam vs the replicable gate.** This is the seam the MV
	 * replicable-determinism gate fires BEFORE (the gate runs at
	 * `registerMaterializedView`, ahead of this call). A module materializing its
	 * store late here is therefore fine PROVIDED its `getBackingHost` capability
	 * surface still resolves eagerly — see the eager-resolution invariant on
	 * {@link BackingHost.requiresReplicableDerivations}. A host that both demands
	 * replicable derivations AND defers `getBackingHost` to this call would slip the
	 * gate; the attach core's defensive guard catches that as a loud INTERNAL error.
	 */
	ensureBackingForAttach?(
		db: Database,
		schemaName: string,
		tableName: string,
		backingSchema: TableSchema,
	): Promise<void>;

	/**
	 * Optional. Retire the durable backing when a maintained table is detached
	 * (`alter table … drop maintained`), leaving the table ORDINARY and
	 * user-writable with its current (maintained) rows intact. The counterpart to
	 * {@link ensureBackingForAttach}: a module that migrated the table into a
	 * separate durable store on attach migrates the rows back into ordinary
	 * storage here and drops the store, so subsequent reads/writes route through
	 * the ordinary table surface.
	 *
	 * `plainSchema` is the detached (derivation-less) schema. It can carry columns
	 * marked `notNullUnverified`; a module that saves its own catalog saves that too.
	 * A module whose
	 * derivation writes left ordinary storage incomplete repairs it here too.
	 * Modules with nothing to migrate or repair (memory, and the store module,
	 * whose backing host writes the table's ordinary data and index stores) omit
	 * the method. Omit ⇒ detach is catalog-only.
	 */
	retireBackingForAttach?(
		db: Database,
		schemaName: string,
		tableName: string,
		plainSchema: TableSchema,
	): Promise<void>;

	/**
	 * Optional. Discard the durable backing {@link ensureBackingForAttach} freshly
	 * created when a FRESH attach (not a re-attach over an already-maintained table)
	 * FAILS after the store was created (a reconcile / declared-constraint
	 * violation). The table reverts to its original ordinary form; this drops the
	 * just-created store and leaves ordinary storage UNTOUCHED — distinct from
	 * {@link retireBackingForAttach}, which migrates store rows back into ordinary
	 * storage (here the ordinary storage still holds the pre-attach rows and the
	 * store is empty / rolled-back, so a migrate would clobber them).
	 *
	 * Only called for a fresh attach (no prior derivation) whose reconcile did not
	 * commit, AND only from the `alter table … set maintained` verb — NOT from
	 * `create table … maintained`, where the create path's own `dropTable` already
	 * retires the store (a discard there would double-drop). That verb gating lives
	 * on the `discardBackingOnFailure` flag of `attachMaintainedDerivation`, where
	 * the full rationale and the firing condition are documented. No-op for modules
	 * with a single physical storage. Omit ⇒ attach failure is catalog-only rollback
	 * (today's behavior).
	 */
	discardBackingForAttach?(
		db: Database,
		schemaName: string,
		tableName: string,
	): Promise<void>;

	/**
	 * Alter an existing table's structure. Called by ALTER TABLE for
	 * data-affecting changes — every `SchemaChangeInfo` arm: ADD / DROP /
	 * RENAME COLUMN, ADD / DROP / RENAME CONSTRAINT, ALTER COLUMN, ALTER
	 * PRIMARY KEY. RENAME TABLE is schema-only and routes through `renameTable`,
	 * not this method. See docs/module-authoring-schema-changes.md § "Schema Changes
	 * (`SchemaChangeInfo`)" for the per-arm mandate each arm carries.
	 *
	 * Returns the updated TableSchema after the operation. The engine registers it
	 * verbatim, carrying over only constraint-verification state, so build it from the
	 * REGISTERED record: a module that keeps its own copy refreshes it from `table_modified`
	 * (docs/module-authoring-schema-changes.md § The registered record is the authority).
	 *
	 * If not implemented, the engine rejects data-affecting ALTER operations
	 * (`renameColumn` degrades to an engine-side schema-only rename instead).
	 *
	 * `rows` is an optional {@link IssuerRowSources}. When supplied, the row-validating arms
	 * (`addConstraint … unique`, `alterColumn … set collate` / `set data type` / `set not null`)
	 * MUST judge `rows.effective` rather than the module's own rows for `CONSTRAINT` /
	 * `MISMATCH`, and the module's own committed rows plus each of `rows.savepoints` for `BUSY`.
	 */
	alterTable?(
		db: Database,
		schemaName: string,
		tableName: string,
		change: SchemaChangeInfo,
		rows?: IssuerRowSources,
	): Promise<TableSchema>;

	/**
	 * The rows `tableName` would show the connection `db` is running after each rollback the open
	 * transaction could still perform, or undefined when that connection has no open work on the
	 * table (every state then equals the rows it can see now, so there is nothing extra to judge).
	 *
	 * Read by the row-validating DDL the ENGINE judges rather than the module: the existing-row
	 * CHECK scan of `add constraint … check` and `add column … check`, and the orphan scan of
	 * `add constraint … foreign key` and `add column … references`, which pairs the child's and
	 * the parent's states by rollback point. Each re-runs its scan over each state and refuses
	 * with `BUSY` when one would violate the new rule (`rolledBackRowsWouldViolate`;
	 * docs/module-authoring-transactions.md § DDL inside an open transaction). Rows are in the
	 * table's current column layout: called after the module's own `alterTable` for `add column`,
	 * before it for `add constraint … check`, and from inside the module's own
	 * `alterTable(addConstraint)` for a foreign key, for the child and the parent table alike — so
	 * it must take no latch a schema change holds.
	 *
	 * Read-only: must not drain, flush or otherwise mutate. `ddl` names the statement as the user
	 * wrote it, for the one refusal a module raises itself — a state it holds but cannot report
	 * (the isolation layer over an overlay module without `VirtualTable.savepointRowSources`)
	 * must refuse, not pass.
	 *
	 * Optional; a module without it is not judged (status quo), which is correct for a module
	 * whose DDL rolls back with its data. As a foreign key's PARENT, though, a table is read as
	 * unchanged by any rollback when its module lacks the hook — whatever the CHILD module's DDL
	 * does, so a parent row that module rolls back can still leave an orphan under a foreign key
	 * that survives (see `foreignKeyRollbackPoints`).
	 */
	restorableRowStates?(
		db: Database,
		schemaName: string,
		tableName: string,
		ddl: string,
	): Promise<RestorableRowStates | undefined>;

	/**
	 * Apply a metadata-tag edit: `alter table … set / add / drop tags` on the table, a
	 * column, or a named constraint. Presence is the opt-in. Without this hook those
	 * statements stay catalog-only, so a module that keeps its own durable table definition
	 * implements it to save the edit and to refuse one it cannot accept.
	 *
	 * The engine has already validated the statement and calls this before it touches the
	 * catalog, so a throw fails the statement with the error unchanged and the catalog
	 * as it was. Undoing anything the module wrote before throwing is the module's duty.
	 * The returned schema differs from the module's stored one in tags only, and the engine
	 * registers it. `ANALYZE` statistics are kept if the return omits them, and the
	 * generated-column graph is re-derived.
	 *
	 * Applies the edit or throws; it never accepts the call and leaves the edit unapplied.
	 * Not called for an empty `add tags ()` or `drop tags ()`, which change nothing.
	 * See docs/module-authoring-schema-changes.md § "`alterTags`: metadata-tag edits".
	 */
	alterTags?(
		db: Database,
		schemaName: string,
		tableName: string,
		change: TagChangeInfo,
	): Promise<TableSchema>;

	/**
	 * Rename a table. Called by ALTER TABLE ... RENAME TO before the engine
	 * updates the in-memory schema catalog.
	 *
	 * The module is responsible for re-keying any internal handles, moving
	 * physical storage, and updating any persistent catalog entries it owns.
	 * The engine updates the `SchemaManager` after this call returns.
	 *
	 * If not implemented, RENAME TO is treated as a schema-only rename; modules
	 * that persist data keyed by the table name must implement this hook. The engine also
	 * refuses `ALTER TABLE … ALTER PRIMARY KEY` for a module without it: the fallback rebuild
	 * ends by renaming a shadow table over the original, so the rows would stay under the
	 * shadow name (`assertModuleCanRebuild`).
	 *
	 * `ddl` carries the statement's canonical, fully-qualified SQL under the same
	 * rule as {@link SchemaChangeInfo}'s `ddl`: set only when this call IS the
	 * statement's action, and an emitter-backed module emits its schema-change
	 * event iff it is set — putting the text (and the old table name, as
	 * `oldObjectName`) on the event. Absent ⇒ engine-internal step ⇒ no event.
	 */
	renameTable?(
		db: Database,
		schemaName: string,
		oldName: string,
		newName: string,
		ddl?: string,
	): Promise<void>;

	/**
	 * Optional second phase of RENAME TABLE, called by the engine at the END of
	 * ALTER TABLE ... RENAME TO — AFTER the engine has propagated the rename into every
	 * dependent object (rewriting CHECK / FK / partial-index predicates in OTHER tables,
	 * plus view and materialized-view bodies) and fired their schema-change events.
	 *
	 * A module that persists its catalog by table name uses this to drop any now-superseded
	 * OLD-name catalog state, but only once those dependent rewrites are durable. Splitting
	 * the old-name removal out of {@link renameTable} (which runs BEFORE propagation) keeps
	 * the durable catalog from ever holding a dependent that names a table already deleted:
	 * a crash in that gap would otherwise strand an un-rehydratable set. Modules that keep no
	 * per-name persistent catalog can omit this hook.
	 *
	 * Called for EVERY rename, whether or not {@link renameTable} exists — so it is also where a
	 * WRAPPER module moves its own name-keyed state when the module it wraps has no
	 * `renameTable`: the engine then performs a catalog-only rename and calls no other rename
	 * hook. Unlike `renameTable`, presence here is never read as a capability.
	 */
	finalizeRename?(
		db: Database,
		schemaName: string,
		oldName: string,
		newName: string,
	): Promise<void>;

	/**
	 * Optional. Called by APPLY SCHEMA before the migration-DDL loop runs, iff
	 * there are migration statements to execute. The module may use this to
	 * open an in-memory overlay/batch that subsequent create/destroy/alter
	 * callbacks (during the loop) join, so the whole APPLY SCHEMA produces a
	 * single substrate commit.
	 *
	 * Called a second time in the same APPLY SCHEMA when any module refuses the
	 * first batch's end and the migration can still be undone, to hold the unwind;
	 * see {@link endSchemaBatch}.
	 *
	 * The hook runs inside the engine's exec() mutex hold, so the batch lives
	 * entirely within one engine-level execution scope.
	 *
	 * Modules that own no tables in `schemaName` should no-op.
	 */
	beginSchemaBatch?(db: Database, schemaName: string): Promise<void>;

	/**
	 * Optional. Called exactly once per successful `beginSchemaBatch`, on both
	 * success (`error` undefined) and failure (`error` is the failure that
	 * aborted the migration loop). On error, the module should discard the
	 * in-flight overlay; on success, it commits.
	 *
	 * On failure the engine has normally ALREADY unwound the migration inside the
	 * batch: each landed step's undo DDL ran through this module's ordinary DDL
	 * hooks before this call, and the catalog is back at its pre-apply state. A
	 * module that discards its overlay here therefore discards the forward and
	 * the undo DDL together and rewinds to the pre-apply substrate; a module that
	 * has no overlay has had both applied for real. Either way the substrate
	 * agrees with the catalog. See docs/schema-declarative.md § Failure and restoration.
	 *
	 * NOTE: the exception is an UNRESTORABLE failure (a data-destroying step ran,
	 * so no unwind happened and the catalog keeps the steps that landed). A module
	 * that discards its overlay then rewinds a substrate the catalog still
	 * describes as migrated. No built-in module discards (the store module has no
	 * batch hooks), so nothing observes this today; if one ever does, it should
	 * commit rather than discard on an error whose message says "partially
	 * migrated", or the engine should pass the verdict here explicitly.
	 *
	 * Throwing refuses the commit, and a refusal must mean nothing from that batch
	 * reached the store: the engine relies on that when it tolerates a second
	 * refusal below. The batch is over either way, so be ready for another begin.
	 * - **With `error` set,** a throw is logged and swallowed, so the original
	 *   cause survives.
	 * - **With no `error`,** a throw fails the apply even though every step ran. The
	 *   engine unwinds it as above, unless a data-destroying step ran, but the first
	 *   batch is closed by then, so the undo DDL arrives in a second begin/end pair.
	 *   "Exactly once" therefore holds per begin, not per apply. The module that
	 *   threw is in that second batch too, and may receive undo DDL for changes its
	 *   store never received, which it must accept (a drop of something it never
	 *   built, say).
	 * - **The second batch always ends with no error,** even if an undo statement
	 *   failed, so commit what it holds. A second refusal is tolerated from a module
	 *   that also refused the first commit, since its store still holds the pre-apply
	 *   state. From a module whose first commit landed, it reports the schema as not
	 *   restored, since its store then holds the migration under a restored catalog.
	 *
	 * Defining this hook has one cost beyond the module itself: since it could refuse the
	 * commit after a primary-key rebuild, `apply schema` refuses every rebuild while any such
	 * module is registered, whichever module owns the table.
	 *
	 * See docs/schema-undo-plan.md § A refused commit and § A primary-key rebuild.
	 */
	endSchemaBatch?(db: Database, schemaName: string, error?: unknown): Promise<void>;

	/**
	 * Optional. Fired exactly once per successful `apply schema X` of a
	 * **logical** schema, after the lens layer is fully deployed — every lens
	 * view + slot is registered and the deployment snapshot has been rotated into
	 * the `DeclaredSchemaManager`. Hands every registered module the
	 * {@link LensDeploymentSnapshot} that `deployLogicalSchema` just built for
	 * `logicalSchemaName` (read back from the manager's rotated `current`, never
	 * re-derived), so a module backing the basis can realise / reconcile its
	 * backing relations against the freshly deployed lens (e.g. the Lamina adapter's
	 * deploy → basis-reconcile path; see `docs/lens-deployment.md` § Module deployment
	 * notification).
	 *
	 * Firing contract:
	 * - **Once per successful apply.** Fires only when `deployLogicalSchema`
	 *   completed without throwing — the deploy is atomic, so a blocked deploy
	 *   (prover error, etc.) never reaches here. A **physical** `apply schema`
	 *   deploys no lens and never fires it.
	 * - **After deploy, not inside a migration batch.** The logical-apply path runs
	 *   no `beginSchemaBatch`/`endSchemaBatch` migration-DDL loop (that is the
	 *   basis / physical path); the notification fires once the lens catalog
	 *   mutation + snapshot rotation are complete — the logical-apply analogue of
	 *   "after `endSchemaBatch`".
	 * - **Snapshot scoped to the affected schema.** `snapshot` is the deployment of
	 *   `logicalSchemaName` only (its just-rotated `current`). An empty deploy —
	 *   every logical table removed from the declaration — still fires, carrying an
	 *   empty-`tables` snapshot, so a consumer can observe the detach.
	 * - **Every registered module is notified, in registration order.** A module
	 *   that backs none of the basis relations should no-op (mirrors the
	 *   `beginSchemaBatch` "owns no tables ⇒ no-op" contract).
	 * - **Errors propagate.** The lens is already deployed when this fires; a
	 *   notification that throws aborts `apply schema X` with that error so the
	 *   caller learns the module's reconcile failed. The deployed lens is **not**
	 *   rolled back — a subsequent re-apply re-fires the notification.
	 * - **Fires while the exec mutex is held.** `apply schema X` is a statement, so
	 *   this hook is awaited mid-statement. A listener whose reconcile re-enters the
	 *   engine (e.g. `Database.ingestExternalRowChanges`, which re-acquires the same
	 *   mutex) MUST NOT await that re-entrant work inline — it deadlocks on the
	 *   chained mutex. Detect the context via {@link Database._isExecuting} and defer
	 *   the re-entrant work to fire-and-forget (it queues on the mutex and runs the
	 *   instant the apply releases it). The sync layer's basis-lifecycle recorder is
	 *   the reference consumer.
	 *
	 * May be sync or async; the engine awaits the result. Omit ⇒ the module is
	 * never consulted on deploy (today's behavior).
	 */
	notifyLensDeployment?(
		db: Database,
		logicalSchemaName: string,
		snapshot: LensDeploymentSnapshot,
	): void | Promise<void>;

	/**
	 * Optional. Called once by {@link Database.registerModule} when this module is
	 * registered on a database, before any table hook (`create`/`connect`/`alterTable`/…)
	 * can fire. A module that must observe the database from the very first statement —
	 * e.g. a persistent-storage module that persists views, which never route through a
	 * table hook — subscribes to `db.schemaManager.getChangeNotifier()` here rather than
	 * waiting for its first table hook to hand it a `db`.
	 *
	 * Synchronous and side-effect-light by contract: it runs inside `registerModule`, which
	 * is itself synchronous, so an async hook could not be awaited. It is called LAST, after
	 * the module is registered and its events are hooked, so a throw propagates out of
	 * `registerModule` but does NOT unregister the module — do not use it to reject a
	 * registration. Registering the SAME module instance on a second `Database` surfaces
	 * whatever a module does about that here rather than at first table use.
	 * Omit ⇒ never called (today's behavior).
	 */
	onRegister?(db: Database, moduleName: string): void;

	/**
	 * Optional pre-flight veto: throw when this module would be UNABLE to durably
	 * persist the catalog entry for `object`. Consulted over every registered module
	 * by the CREATE TABLE / CREATE VIEW / CREATE MATERIALIZED VIEW / CREATE ASSERTION /
	 * ALTER … SET TAGS paths BEFORE the object is registered (or, for a materialized view, inside `materializeView`'s
	 * existing rollback arm), so a rejection leaves the statement a clean no-op.
	 *
	 * Why a veto instead of an error on the persist itself: catalog persistence for
	 * views, materialized views and assertions rides the `SchemaChangeNotifier`, and a store module
	 * chains the actual write onto an async queue. {@link whenSchemaPersisted} reports a
	 * failed write to the statement, but only once the change is committed and in effect.
	 * This hook is the one point where a module can refuse a definition it could never
	 * write, with nothing to undo. See `docs/view-persistence.md`.
	 *
	 * Every registered module gets the veto, and one that would not persist `object` must
	 * no-op: views, materialized views and assertions are not owned by any one module the way a table
	 * is, and the `'table'` kind is likewise offered to every module regardless of who owns
	 * the table. Synchronous by contract: the check must be a pure function of the schema
	 * (no IO) — so a module answering for `'table'` must decide ownership from what it
	 * already holds in memory, not by reading its catalog. Omit ⇒ never consulted (today's
	 * behavior).
	 *
	 * Call sites, each ahead of its statement's first side effect: `SchemaManager.createTable`
	 * (before `module.create`, so a refusal leaves no storage behind); `emitCreateView`
	 * (before `schema.addView`); `emitCreateAssertion`; `materializeView` (inside its existing rollback arm — an
	 * MV's DDL text does not exist until the derivation is attached); the two view/MV SET
	 * TAGS paths in `SchemaManager` (tags ride the persisted DDL); and both ALTER RENAME
	 * arms in `runtime/emit/alter-table.ts`, which reach this through
	 * `assertRenameDependentsPersistable` — the pre-flight scan that offers the
	 * PROSPECTIVE (rewritten-on-a-clone) body of every dependent view / materialized view /
	 * assertion and the prospective record of every dependent TABLE (the FK / CHECK / partial-index
	 * rewrites a rename propagates into other tables), plus, for a renamed materialized
	 * view, its own prospective record under the new name.
	 *
	 * `create table` is gated here too — `module.create`'s own failure reaches the statement,
	 * but that hook does not see the persisted DDL text. The import / rehydrate path
	 * (`buildTableSchemaFromAST` via `importTable` / `importCatalog`) deliberately is NOT
	 * gated: a catalog written before this guard existed must still open. Neither is
	 * `CREATE INDEX`, whose catalog write is awaited inside `module.createIndex` and so
	 * already fails the statement.
	 *
	 * Not covered: a `select *` materialized view's persisted backing COLUMN LIST shifts
	 * under a column rename with no AST change and no persist event, so nothing asks here
	 * (see the `NOTE:` on `restoreUnaffectedMaterializedViews`).
	 */
	assertCatalogObjectPersistable?(
		db: Database,
		kind: CatalogObjectKind,
		object: CatalogObject,
	): void;

	/**
	 * Optional: resolve once every schema change announced so far is durable, and reject if
	 * saving one failed. For a module that saves its catalog in response to
	 * `SchemaChangeNotifier` events, which are synchronous and cannot be awaited.
	 *
	 * The engine calls it on every registered module at the end of a statement that announced a
	 * schema change, after the statement's implicit transaction has finished, and from
	 * `Database.close()`. A rejection fails the statement, or the close, once everything else
	 * about it is done. The change stays in effect for the session, because its transaction has
	 * committed, so the error should say so. Report each failure once: the next call is about
	 * later changes.
	 *
	 * The execution mutex is held during the call. The work it waits for must therefore never run
	 * a statement on the database, or wait for one: that deadlocks.
	 *
	 * Omit ⇒ the statement does not wait. See `docs/view-persistence.md`.
	 */
	whenSchemaPersisted?(): Promise<void>;

	/**
	 * Set BY a wrapping module ON the module it wraps, never by a module on itself and never
	 * read by the engine. A module that commits part of an open transaction early (the store
	 * does, before DDL that rewrites its storage) awaits this first, if it is set.
	 *
	 * The wrapper then writes the rows it has staged for `db` into the wrapped module's tables,
	 * without committing, so that the early commit covers them too. Otherwise the wrapped module
	 * would commit rows derived from the staged ones, such as a materialized view's, while a
	 * rollback could still remove the rows they were derived from. A rejection means the early
	 * commit must not happen.
	 */
	beforeEarlyCommit?: (db: Database) => Promise<void>;
}

/**
 * The catalog object classes {@link VirtualTableModule.assertCatalogObjectPersistable}
 * arbitrates. `'view'` carries a {@link ViewSchema}; `'materializedView'` carries the
 * maintained {@link TableSchema} (the unified MV record); `'table'` carries an ordinary
 * {@link TableSchema} — either a table being created (`CREATE TABLE`, pre-`module.create`)
 * or one whose own catalog entry a RENAME propagation would rewrite (its FKs, CHECK
 * expressions or partial-index predicates name the renamed object). A maintained table is
 * offered under BOTH kinds: a store-hosted materialized
 * view persists an ordinary table bundle alongside its MV entry. `'assertion'` carries an
 * {@link IntegrityAssertionSchema}.
 */
export type CatalogObjectKind = 'view' | 'materializedView' | 'table' | 'assertion';

/** What {@link VirtualTableModule.assertCatalogObjectPersistable} is handed; {@link CatalogObjectKind} says which. */
export type CatalogObject = ViewSchema | TableSchema | IntegrityAssertionSchema;

/** What a tag statement addresses. Column and constraint names are in their stored spelling. */
export type TagChangeTarget =
	| { kind: 'table' }
	| { kind: 'column'; columnName: string }
	| { kind: 'constraint'; constraintName: string };

/**
 * A tag statement as the user wrote it. `replace` is SET TAGS, `merge` is ADD TAGS and
 * `drop` is DROP TAGS. Tag keys are verbatim (they are case-sensitive), and a `null` value
 * in `tags` is a stored value, not a delete.
 */
export type TagEdit =
	| { readonly mode: 'replace' | 'merge'; readonly tags: Readonly<Record<string, SqlValue>> }
	| { readonly mode: 'drop'; readonly keys: readonly string[] };

/**
 * The tag edit passed to {@link VirtualTableModule.alterTags}. It carries the edit rather
 * than the resulting set because the module computes the result against its own stored
 * view, which may hold keys the engine's live view does not, and the reverse.
 *
 * `ddl` follows the rule of {@link SchemaChangeInfo}'s `ddl`: an emitter-backed module emits
 * a schema-change event iff it is set, shaped by `tagChangeEventShape`.
 */
export type TagChangeInfo = { readonly target: TagChangeTarget; readonly ddl?: string } & TagEdit;

/**
 * Defines the structure for schema change information passed to xAlterSchema
 */
export type SchemaChangeInfo = (
	| {
		type: 'addColumn';
		columnDef: ColumnDef;
		/**
		 * Per-row backfill for a column whose value is a function of its row: a
		 * non-foldable DEFAULT (e.g. `new.<col>`), or a GENERATED ALWAYS AS expression.
		 * Given an existing row, returns that row's value for the new column. Absent for
		 * a literal / NULL default (the module bulk-writes the folded value) and for a
		 * column with neither. The engine builds it from the column's DEFAULT / generated
		 * expression evaluated against the existing row, so a module that appends the new
		 * column should call it per existing row instead of writing a single value.
		 *
		 * Its presence is also what a module's "NOT NULL needs a value source" gate should
		 * key on: an evaluator IS a usable source, and a row it evaluates to NULL is
		 * rejected per row during the backfill.
		 */
		backfillEvaluator?: (row: Row) => SqlValue | Promise<SqlValue>;
		/**
		 * Insert the new column at this index instead of appending. Undefined (the normal
		 * case, and what SQL `alter table … add column` always produces) means append.
		 * A module that cannot honour a position must reject it rather than silently append.
		 *
		 * There is no SQL syntax for this — it is reachable only from an in-process module
		 * wrapper. The one caller today is the transaction-isolation overlay, which keeps a
		 * private bookkeeping column last and so must insert ahead of it.
		 *
		 * NOTE: the engine's own ADD COLUMN pipeline assumes an append in one place a wrapper
		 * can reach — the per-row context it evaluates a column-level CHECK against is built as
		 * `[...existingRow, value]` (`buildAddColumnChecks` in planner/building/alter-table.ts).
		 * So a wrapper that redirects an *engine-driven* `alter table … add column` to a
		 * non-append position must not rely on a column-level CHECK on that column; it would be
		 * evaluated against the append layout. Applying the change straight to a module (the
		 * isolation overlay's case) never goes near that path.
		 */
		insertAtIndex?: number;
	}
	| { type: 'dropColumn'; columnName: string }
	| { type: 'renameColumn'; oldName: string; newName: string; newColumnDefAst?: ColumnDef }
	| { type: 'alterPrimaryKey'; newPkColumns: ReadonlyArray<{ index: number; desc: boolean }> }
	| {
		type: 'addConstraint';
		constraint: TableConstraint;
		/**
		 * Set only while a failed `apply schema` is being unwound, on the call that puts back
		 * a constraint the table already had. The target is the pre-apply state whether or not
		 * that state would pass a fresh check, so skip every judgement of the existing rows and
		 * still build everything that installs the constraint, covering index included. A module
		 * that ignores this fails safely: its scan refuses, and the apply reports that the
		 * schema could not be restored.
		 */
		restoring?: true;
	}
	| {
		/**
		 * DROP CONSTRAINT — remove a named table-level constraint by name. The module
		 * resolves the class (CHECK / UNIQUE / FOREIGN KEY), rewrites its schema, and
		 * returns the updated TableSchema. No row migration is needed (constraints
		 * don't change row shape), though dropping a UNIQUE may also tear down the
		 * secondary index backing it.
		 */
		type: 'dropConstraint';
		constraintName: string;
	}
	| {
		/**
		 * RENAME CONSTRAINT — change a named table-level constraint's name. The module
		 * resolves the class and rewrites its schema (and, for a UNIQUE backed by an
		 * implicit covering index named after the constraint, renames that index too).
		 */
		type: 'renameConstraint';
		oldName: string;
		newName: string;
	}
	| {
		/**
		 * ALTER COLUMN with exactly one attribute change.
		 *
		 * Module contract:
		 *   - setNotNull=true with rows containing NULL → throw CONSTRAINT.
		 *     If a DEFAULT is currently set on the column, the module should
		 *     first backfill NULL values with the default and then tighten.
		 *   - setDataType: schema-only if physical type unchanged; otherwise the
		 *     module must convert each row and throw MISMATCH on loss (narrowing,
		 *     NaN, overflow).
		 *   - setDefault / drop default: schema-only. New inserts pick up the
		 *     new default; existing rows are untouched.
		 *   - setCollation: change the column's collation. A module that re-keys its
		 *     own structures (memory AND the store) must re-key / re-sort any PK / UNIQUE /
		 *     index that orders by the column and re-validate uniqueness under the new
		 *     collation (a set unique under BINARY may collide under NOCASE → throw
		 *     CONSTRAINT). The store keys each PK column under its own collation
		 *     (`StoreTable.pkKeyCollations`) and so physically re-keys the data store +
		 *     rebuilds dependent secondary indexes on a PK-column change, throwing
		 *     CONSTRAINT all-or-nothing on a collision. A module that *cannot* re-key
		 *     (e.g. it enforces the PK physically under a single fixed key collation it
		 *     can't change) may instead negotiate accept-when-consistent /
		 *     reject-when-divergent: apply schema-only when the target equals that fixed
		 *     collation, and throw UNSUPPORTED (sited) when it diverges — never silently
		 *     no-op. Unlike tags, collation is real schema.
		 */
		type: 'alterColumn';
		columnName: string;
		setNotNull?: boolean;
		setDataType?: string;
		setDefault?: Expression | null;
		setCollation?: string;
	}
) & {
	/**
	 * Canonical, fully-qualified SQL for the ONE statement this call carries out —
	 * the text a peer re-executes to reproduce it. Set by the engine only for the
	 * call that IS the statement's action (rendered at plan-build time from the
	 * resolved table reference, so the table identifier is schema-qualified
	 * regardless of how the user spelled it).
	 *
	 * ABSENT means "engine-internal sub-step" — the inline-constraint installs and
	 * revert calls of `runAddColumn`, and the materialized-view backing reshapes —
	 * and a module must emit NO schema-change event for that call. The rule an
	 * emitter-backed module owes: emit a schema-change event for an `alterTable`
	 * call **iff** `ddl` is set, and put this text on the event. This is what keeps
	 * one statement = one event (`add column x text unique` is one `addColumn` call
	 * plus one `addConstraint` call, but announces once, with the whole statement's
	 * text). See `docs/module-authoring-schema-changes.md` § Schema Changes.
	 */
	readonly ddl?: string;
};

/**
 * Type alias for the common usage pattern where specific table and config types are not known.
 * Use this for storage scenarios like the SchemaManager where modules of different types are stored together.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyVirtualTableModule = VirtualTableModule<any, any>;
