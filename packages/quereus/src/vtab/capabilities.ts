import type { SqlValue, Row, CompareFn } from '../common/types.js';
import type { IndexSchema, TableSchema, UniqueConstraintSchema } from '../schema/table.js';

/**
 * How a module's DDL (schema-change) statements behave with respect to the
 * enclosing transaction. A single worst-case summary across every DDL statement
 * the module can execute — per-statement detail belongs in the backend docs, not
 * this flag. Severity order (least → most surprising):
 *
 *  - `'transactional'` — the reference semantics: a schema change is part of the
 *    enclosing transaction. The catalog entry and physical structures are buffered
 *    with the transaction, visible to later statements inside it, made durable
 *    atomically with the DML at commit, and discarded whole on `rollback` /
 *    `rollback to savepoint`. No built-in module reaches this tier today.
 *  - `'non-transactional'` — the schema change escapes the transaction (it survives
 *    `rollback`) but buffered DML still rolls back normally. This is the memory
 *    module, and the store's non-committing DDL statements.
 *  - `'auto-commit'` — executing certain DDL commits the module's buffered
 *    transaction at DDL time: the schema change AND every buffered write become
 *    durable immediately, and a later `rollback` undoes nothing. This is the store
 *    module (its row-rewriting ALTER arms and `renameTable` flush pending ops).
 *
 * A module declares its WORST case: the store does both non-transactional and
 * auto-committing DDL, so it declares `'auto-commit'`.
 *
 * Consumed by the `ddl_transaction_policy = 'strict'` gate, which refuses a
 * module-dispatching DDL statement inside an explicit transaction on any module
 * whose tier is not `'transactional'`. See `runtime/emit/ddl-transaction-policy.ts`
 * and docs/module-capabilities.md § "DDL transactionality tiers".
 */
export type DdlTransactionality = 'transactional' | 'non-transactional' | 'auto-commit';

/**
 * Capability flags that modules can advertise to consumers.
 * Used for runtime capability discovery and isolation layer decisions.
 */
export interface ModuleCapabilities {
	// ── Advisory / non-binding flags ──────────────────────────────────────────
	// The five flags below (isolation, savepoints, persistent, secondaryIndexes,
	// rangeScans) are ADVISORY: the engine does NOT consult them to choose a code
	// path. They are asserted only in tests, and the isolation layer augments
	// `isolation` / `savepoints` for its own bookkeeping — nothing reads them as a
	// gate. Toggling one changes no engine behavior. Only `delegatesNotNullBackfill`,
	// `delegatesAddCheckValidation`, `permitsOrphanedForeignKeyRows`,
	// `permitsGrandfatheredNotNullViolators`, and `ddlTransactionality` (below)
	// are live capability gates. See docs/module-capabilities.md § "Surface inventory".

	/** Advisory: module provides transaction isolation (read-your-own-writes, snapshot reads). Not engine-consulted. */
	isolation?: boolean;

	/** Advisory: module supports savepoints within transactions. Not engine-consulted. */
	savepoints?: boolean;

	/** Advisory: module persists data across restarts. Not engine-consulted. */
	persistent?: boolean;

	/** Advisory: module supports secondary indexes. Not engine-consulted. */
	secondaryIndexes?: boolean;

	/** Advisory: module supports range scans (not just point lookups). Not engine-consulted. */
	rangeScans?: boolean;

	/**
	 * Module owns ADD-COLUMN NOT-NULL-backfill semantics and opts out of the
	 * engine-generic rejection.
	 *
	 * Default/absent ⇒ the engine rejects `ALTER TABLE … ADD COLUMN <NOT NULL,
	 * no usable DEFAULT>` on a non-empty table before dispatching to the module
	 * (see `validateNotNullBackfill` in `runtime/emit/alter-table.ts`).
	 *
	 * When true, the engine skips that pre-check and delegates the decision to
	 * the module's `alterTable`. Intended for modules that are structurally
	 * total for schema changes — a migration always commits and NOT NULL is
	 * declared on the new schema and enforced at write time going forward,
	 * rather than applied retroactively to pre-existing rows. Such a module must
	 * still perform its own validation in `alterTable` if it wants any.
	 *
	 * A module whose `alterTable` leaves pre-existing rows NULL in the new NOT
	 * NULL column must ALSO say so: return that column with `notNullUnverified`
	 * (per column), or declare `permitsGrandfatheredNotNullViolators` (every
	 * column, for good). This flag only hands the decision over (a delegating
	 * module may still reject the add or backfill a value), so on its own it does
	 * not tell the planner that reads may see NULL there.
	 *
	 * Native modules (memory, store) leave this off, so their behavior — and
	 * Quereus's own conformance suite — is unchanged.
	 */
	delegatesNotNullBackfill?: boolean;

	/**
	 * Module owns the existing-row judgement of `ALTER TABLE … ADD CONSTRAINT …
	 * CHECK` and opts out of the engine's scan.
	 *
	 * Default/absent ⇒ the engine scans the existing rows before the CHECK is
	 * declared anywhere and refuses the statement with `CONSTRAINT` (or `BUSY`,
	 * when only a row a rollback could restore violates it); see
	 * `rejectCheckViolatedByExistingRows` in `runtime/emit/add-constraint.ts`.
	 *
	 * When true, the engine skips that scan and the module decides: it may refuse
	 * the add, or accept it over rows that violate the CHECK (declared on the new
	 * schema and enforced on forward writes). A module whose `alterTable` accepts
	 * the CHECK without establishing that every stored row satisfies it MUST
	 * return it with `unverified: true` (`RowConstraintSchema.unverified`);
	 * absent means verified, as for every other answer, and the planner then
	 * lifts the CHECK into facts that make a violating row vanish from queries
	 * that contradict it — the module's bug, not checked by the engine. A module
	 * with no `alterTable` has nobody to judge the rows, so the engine registers
	 * the CHECK unverified. The same skip applies to `apply schema`'s re-check of
	 * CHECKs over recreated objects, which marks each CHECK it skips unverified.
	 * Not covered: a CHECK declared inline on `ADD COLUMN`, which the engine
	 * always validates. The sibling of `delegatesNotNullBackfill`, which hands
	 * over the NOT NULL backfill decision the same way.
	 *
	 * Native modules (memory, store) leave this off, so their behavior — and
	 * Quereus's own conformance suite — is unchanged.
	 */
	delegatesAddCheckValidation?: boolean;

	/**
	 * Module may carry a row whose declared foreign-key value matches no row in
	 * the referenced parent table (an "orphan"). Typical sources: `ALTER TABLE …
	 * ADD CONSTRAINT … FOREIGN KEY` succeeding against non-conforming rows and
	 * grandfathering them, or a replicated backend deleting a parent row through
	 * a path the engine never sees.
	 *
	 * Default/absent ⇒ the planner treats every declared FK as a hard inclusion
	 * dependency (`child.fk ⊆ parent.pk`): `lookupCoveringFK` and
	 * `seedTableForeignKeyInds` (`planner/util/ind-utils.ts`) produce the
	 * existence claim consumed by INNER join elimination, semi/anti-join FK
	 * folds, the fan-out lookup join's `atMostOne-inner` mode, and the coverage
	 * prover's no-row-loss obligation.
	 *
	 * When true, both producers skip every FK whose child OR parent side this
	 * module owns (`foreignKeyTrusted`), so no consumer can conclude
	 * existence (≥1 parent match) from the declaration. The at-most-one claim
	 * (`checkFkPkAlignment`) is unaffected — it follows from the parent's key
	 * being unique, not from inclusion — so LEFT/RIGHT join elimination,
	 * `atMostOne-left` fan-out, and key-preservation FDs survive. Write-time FK
	 * enforcement is likewise unchanged. Native modules (memory, store) leave
	 * this off, so their behavior — and Quereus's own conformance suite — is
	 * unchanged. See invariant OPT-059.
	 *
	 * The blanket form of the per-FK `ForeignKeyConstraintSchema.unverified`,
	 * which says the same for one foreign key and can change; `foreignKeyTrusted`
	 * ORs the two (docs/module-capabilities.md § Constraint verification state).
	 */
	permitsOrphanedForeignKeyRows?: boolean;

	/**
	 * Module may carry a row that lacks a value for a currently-declared NOT NULL
	 * column (a "grandfathered" NULL) — the NOT NULL sibling of
	 * `permitsOrphanedForeignKeyRows`. Typical sources: `ALTER TABLE … ADD COLUMN
	 * <NOT NULL>` / `… SET NOT NULL` succeeding against existing rows and
	 * declaring NOT NULL on the new schema only (forward writes enforced), or a
	 * replicated backend admitting a row from a peer whose older schema epoch
	 * never had the column.
	 *
	 * Default/absent ⇒ the planner trusts a declared NOT NULL as a fact about
	 * every stored row (non-nullable announced column types, NOT NULL UNIQUE
	 * promoted to a key, …), and the lens prover treats a `not null` logical
	 * column whose basis-derived expression is nullable (and that has no total
	 * default) as the deploy-blocking error `lens.nullability-mismatch` — sound
	 * for a declarant that can actually promise totality.
	 *
	 * When true, the planner reads every column of this module's tables as
	 * nullable (`columnNeverNullOnRead`, below) — the blanket form of the
	 * per-column `ColumnSchema.notNullUnverified`, which says the same for named
	 * columns only and can change (docs/module-capabilities.md § Constraint
	 * verification state): announced types say nullable, a
	 * NOT NULL UNIQUE is no longer a key, and no NOT-NULL-derived optimizer fact
	 * is drawn; such a column keeps its declaration as "declared, unverified"
	 * (`isUnverifiedNotNull`). In the lens prover the nullability diagnostic is
	 * demoted to a non-blocking warning-severity advisory for a column carrying
	 * that state (in a body over any mix of modules), and for every column when
	 * every table the built body reads belongs to a declaring module
	 * (`nullabilityDemotion` in `schema/lens-prover.ts`). The advisory is still
	 * emitted, surfaced in the deploy report and `quereus_lens_advisories`, and
	 * ack-governable (`quereus.lens.ack.nullability-mismatch`), but it no longer
	 * blocks the deploy. Reads through the lens may then yield NULL in a declared
	 * NOT NULL column for grandfathered rows. This flag changes NOTHING about
	 * writes: a forward write through the lens still enforces the logical NOT
	 * NULL (`planner/mutation/lens-enforcement.ts`). Native modules (memory,
	 * store) leave this off, so their behavior — and Quereus's own conformance
	 * suite — is unchanged.
	 */
	permitsGrandfatheredNotNullViolators?: boolean;

	/**
	 * Declares how this module's DDL behaves inside a transaction — the fifth LIVE
	 * capability gate alongside `delegatesNotNullBackfill`,
	 * `delegatesAddCheckValidation`, `permitsOrphanedForeignKeyRows`, and
	 * `permitsGrandfatheredNotNullViolators`.
	 * See {@link DdlTransactionality} for the three tiers.
	 *
	 * Default/absent ⇒ `'non-transactional'`. A module must EXPLICITLY claim
	 * `'transactional'`; assuming the clean semantics by default would let every
	 * existing module silently over-promise.
	 *
	 * Read live by the `ddl_transaction_policy = 'strict'` gate: a module-dispatching
	 * DDL statement inside an explicit transaction is refused unless the owning
	 * module's tier is `'transactional'`. Under the default `'permissive'` policy the
	 * flag is not consulted and behavior is unchanged.
	 */
	ddlTransactionality?: DdlTransactionality;
}

/**
 * Capability keys the engine no longer reads, each with the text naming what replaced it.
 * `SchemaManager.registerModule` refuses a module that sets one to `true`
 * ({@link findRetiredCapability}): the module relies on something the engine no longer does.
 */
const RETIRED_CAPABILITIES: Readonly<Record<string, string>> = {
	permitsGrandfatheredCheckViolators: 'mark each CHECK unverified (`RowConstraintSchema.unverified`, `setConstraintVerification`); for `add constraint … check` over existing rows declare `delegatesAddCheckValidation`',
};

/** A retired capability key a module set, and what replaced it. */
export interface RetiredCapability {
	readonly key: string;
	readonly replacement: string;
}

/**
 * The first retired capability key `capabilities` sets to `true`, or undefined. `false` or
 * absent claims nothing the engine could misread, so it passes.
 */
export function findRetiredCapability(capabilities: ModuleCapabilities | undefined): RetiredCapability | undefined {
	if (!capabilities) return undefined;
	// The retired keys are no longer in the type, so read them through a record view.
	const declared = capabilities as Readonly<Record<string, unknown>>;
	for (const [key, replacement] of Object.entries(RETIRED_CAPABILITIES)) {
		if (declared[key] === true) return { key, replacement };
	}
	return undefined;
}

/**
 * The slice of a vtab module a planner-side capability gate consults.
 * Structural, so planner/analysis modules needn't depend on `vtab/module.ts` —
 * shared by `planner/analysis/check-extraction.ts` and
 * `planner/util/ind-utils.ts`.
 */
export interface CapabilityProvider {
	getCapabilities?(): ModuleCapabilities;
}

/**
 * True iff a read of column `columnIndex` of `table` can never yield NULL: the
 * column is declared NOT NULL, the column does not carry `notNullUnverified` (the
 * registered record's per-column statement that its stored rows are not known to
 * satisfy it), the owning module does not declare
 * `permitsGrandfatheredNotNullViolators` (the blanket form of the same statement,
 * for every column of every table), **and**, for a maintained table, its body
 * verifies the NOT NULL it declares (`TableDerivation.unverifiedNotNull` —
 * maintenance stores the body's rows as given). Every read-side consumer of a table column's NOT NULL — announced
 * column types, UNIQUE→key promotion, FK child nullability, partial-UNIQUE and
 * coverage reasoning, access-path shortcuts — goes through this; write-side
 * enforcement reads `column.notNull` directly, since forward writes still enforce
 * the declaration.
 *
 * `module` defaults to the schema's own `vtabModule`; pass it explicitly at sites
 * that resolve the module independently of the schema (`TableReferenceNode`).
 * Logical tables carry no module and fall back to the declaration.
 */
export function columnNeverNullOnRead(
	table: Pick<TableSchema, 'columns' | 'vtabModule' | 'derivation'>,
	columnIndex: number,
	module: CapabilityProvider | undefined = table.vtabModule,
): boolean {
	const column = table.columns[columnIndex];
	if (column?.notNull !== true || column.notNullUnverified === true) return false;
	if (table.derivation?.unverifiedNotNull?.includes(columnIndex)) return false;
	return !permitsGrandfatheredNotNull(module);
}

/**
 * Whether `module` declares `permitsGrandfatheredNotNullViolators`. The single read
 * of the flag: the planner's column read types ({@link columnNeverNullOnRead}) and
 * the lens prover's nullability demotion both ask through here, so "nullable
 * because the module permits grandfathered NULLs" and "demoted because it permits
 * them" cannot disagree.
 */
export function permitsGrandfatheredNotNull(module: CapabilityProvider | undefined): boolean {
	return module?.getCapabilities?.().permitsGrandfatheredNotNullViolators === true;
}

/**
 * Extended interface for tables that can be wrapped by the isolation layer.
 * Provides key extraction and comparison functions needed for merge operations.
 */
export interface IsolationCapableTable {
	/**
	 * Extract primary key values from a full row.
	 * The returned array contains only the PK column values in PK order.
	 */
	extractPrimaryKey(row: Row): SqlValue[];

	/**
	 * Compare two rows by their primary key values.
	 * Must use the module's native key ordering (e.g., binary encoding order for store modules).
	 * @returns negative if a < b, 0 if equal, positive if a > b
	 */
	comparePrimaryKey(a: SqlValue[], b: SqlValue[]): number;

	/**
	 * Get per-column comparator functions for a specific index.
	 * Used when merging index scans from overlay and underlying tables.
	 * Each comparator incorporates DESC ordering and collation for its column.
	 * @param indexName The name of the index
	 * @returns Array of per-column comparators, or undefined if index doesn't exist
	 */
	getIndexComparator?(indexName: string): CompareFn[] | undefined;

	/**
	 * The secondary index this table maintains that enforces `uc`, or undefined when
	 * there is none it can vouch for. See `VirtualTable.getUniqueConstraintIndex` for
	 * the contract a returned index must meet.
	 */
	getUniqueConstraintIndex?(uc: UniqueConstraintSchema): IndexSchema | undefined;

	/**
	 * Get the primary key column indices in the row.
	 * Used to extract PK values from rows.
	 */
	getPrimaryKeyIndices(): number[];
}
