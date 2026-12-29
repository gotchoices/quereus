import type * as AST from '../parser/ast.js';
import type { ChangeScope } from '../planner/analysis/change-scope.js';
import type { CoarsenedKeyInfo } from './view.js';
import type { FunctionSchema } from './function.js';
import type { TableSchema } from './table.js';
import { splitBaseKey } from '../util/qualified-name.js';

/**
 * Set while a host has said that a materialized view's stored rows are missing source changes the
 * engine never saw (`Database.markMaterializedViewBehind`). Runtime state, never serialized.
 */
export interface BehindMark {
	/**
	 * Present while the view is behind: the number of the call that last marked it, unique per
	 * database and increasing. A re-derivation reads it before it starts and ends the state only
	 * if it is unchanged, so a mark that arrives after the source was read is kept.
	 */
	mark?: number;
	/**
	 * The transaction (`TransactionManager.openTransactionId`) whose re-derivation last ended the
	 * state. Until that transaction commits, the view's committed rows are still the old ones.
	 */
	endedInTransaction?: number;
}

/**
 * The optional maintenance contract attached to a {@link TableSchema}: a table
 * carrying a derivation is a **maintained table** — what `create materialized
 * view` produces. One `TableSchema`, one catalog name, one physical incarnation;
 * the derivation records how the table's contents are derived from its sources
 * and is kept consistent by the row-time maintenance manager
 * (`core/database-materialized-views.ts`).
 *
 * Identity (name/schema), storage (module/args), tags, and the physical primary
 * key all live on the owning `TableSchema`; the canonical
 * `create materialized view` DDL is rendered on demand from the unified record
 * (`generateMaintainedTableDDL`). The derivation object is shared by reference
 * across catalog swaps of the owning table (tag updates, index appends), so its
 * runtime state (`stale`, `behind`, `sourceScope`, `bodyFunctions`) survives those swaps.
 */
export interface TableDerivation {
	/** The parsed body AST — any relation-producing QueryExpr (SELECT / VALUES / compound). */
	selectAst: AST.QueryExpr;
	/**
	 * Explicit output-column rename list from the MV-sugar form (`mv(a, b)`).
	 * Retained verbatim for bodyHash parity and DDL round-trip; the table's own
	 * columns are the authoritative output names.
	 */
	columns?: ReadonlyArray<string>;
	/**
	 * `computeBodyHash(viewDefinitionToCanonicalString(columns, selectAst))` — the
	 * canonical DEFINITION hash the declarative differ compares to detect
	 * "definition changed → rebuild". The body string carries any trailing
	 * `with defaults (…)` clause, so a defaults-only edit drifts the hash.
	 */
	bodyHash: string;
	/**
	 * The body's logical key, derived from `keysOf` on the optimized body
	 * (formerly `MaterializedViewSchema.primaryKey`). The table's own
	 * `primaryKeyDefinition` stays the physical (order-by-seeded) key.
	 */
	logicalKey: ReadonlyArray<{ index: number; desc: boolean }>;
	/** Body ordering captured from the optimized body; it leads the physical key (`computeBackingPrimaryKey`). */
	ordering?: ReadonlyArray<{ index: number; desc: boolean }>;
	/**
	 * Present when the table's key is a collation-coarsened lineage key
	 * ({@link CoarsenedKeyInfo}) — colliding source rows last-write-win until
	 * merged. Informational; recomputed wherever the backing shape is re-derived,
	 * never serialized.
	 */
	coarsenedKey?: CoarsenedKeyInfo;
	/**
	 * Qualified (lowercased `schema.table`) names of the base tables the body reads —
	 * including those reached through a plain view, whose body the planner inlines.
	 */
	sourceTables: ReadonlyArray<string>;
	/**
	 * Qualified (lowercased `schema.view`) names of the plain views the body reads,
	 * directly or through other views. An inlined view leaves no node in the plan, so
	 * `sourceTables` cannot name it; dropping one of these marks the table stale.
	 * Re-derived wherever `sourceTables` is, never serialized.
	 */
	sourceViews: ReadonlyArray<string>;
	/**
	 * Indices of the table's columns whose declared NOT NULL the body declares but does not
	 * verify (a source column whose NOT NULL is unverified): maintenance stores the body's
	 * rows as given, so such a column may hold NULL, and `columnNeverNullOnRead` reads it as
	 * nullable. Absent when every NOT NULL is verified. Runtime state, re-derived wherever
	 * `sourceTables` is (`adoptShapeFacts`), never serialized.
	 */
	unverifiedNotNull?: ReadonlyArray<number>;
	/**
	 * Staleness flag set by the schema-change subscription when a source table is
	 * modified/removed in a way that may break the body, or a view the body reads is
	 * dropped. Runtime state, never serialized.
	 */
	stale?: boolean;
	/**
	 * Whether a host has marked the table behind its sources. Independent of `stale`, which the
	 * engine sets for a change of source *shape*; a table may be both. A derivation that replaces
	 * another on the same table keeps the same object, so a mark that arrives while either is
	 * being installed is not lost.
	 */
	readonly behind: BehindMark;
	/**
	 * Whether the installed maintenance plan rebuilds the whole body from a source over
	 * `materialized_view_rebuild_row_threshold`, so the warning about it is logged once per
	 * crossing. Runtime state, never serialized.
	 */
	rebuildOversized?: boolean;
	/**
	 * Cached source-union change-scope, computed at registration
	 * (`MaterializedViewManager.registerMaterializedView`). A `select` from this
	 * table substitutes this scope so a `Database.watch` fires on a *source*
	 * mutation (the table is maintained off the user change log). Runtime state,
	 * never serialized.
	 */
	sourceScope?: ChangeScope;
	/**
	 * The registered function schemas the body's function calls resolved to when this
	 * derivation's maintenance plan was built — i.e. the functions that produced (and
	 * keep producing) the backing's rows. Keyed by `getFunctionKey(name, argc)`.
	 *
	 * The read-side rewrite compares the LIVE resolution of a name against the schema
	 * recorded here by object identity, so a name re-registered to a different function
	 * declines the rewrite instead of serving the old function's stored values.
	 *
	 * Runtime state, never serialized — object identity cannot cross a process boundary.
	 * Re-captured on every re-registration, exactly like `sourceScope`.
	 */
	bodyFunctions?: ReadonlyMap<string, FunctionSchema>;
	/**
	 * Back-pointer to the UNIQUE constraint this covering structure realizes,
	 * recorded eagerly when the coverage prover recognizes coverage. The
	 * authoritative link is the constraint's `coveringStructureName` forward
	 * pointer (see `docs/schema.md`); this is the convenience reverse link.
	 */
	covers?: { schemaName: string; tableName: string; constraintName?: string };
}

/** A {@link TableSchema} that carries a derivation — a maintained table. */
export type MaintainedTableSchema = TableSchema & { derivation: TableDerivation };

/** Narrowing guard: true iff `table` is a maintained table (carries a derivation). */
export function isMaintainedTable(table: TableSchema | undefined): table is MaintainedTableSchema {
	return table?.derivation !== undefined;
}

/** True while a host's mark says the table's stored rows are missing source changes: it reads
 *  through its body and is not maintained. */
export function isBehindSources(derivation: TableDerivation): boolean {
	return derivation.behind.mark !== undefined;
}

/** True when the stored rows may differ from what the body yields now — stale, behind, or both —
 *  so nothing may answer a query over the sources from them. */
export function storedRowsMayDiffer(derivation: TableDerivation): boolean {
	return derivation.stale === true || isBehindSources(derivation);
}

/** Splits a {@link TableDerivation.sourceTables} / `sourceViews` entry into its schema and
 *  object name; an unqualified entry is in `main`. */
export function splitQualifiedSourceName(qualified: string): { schemaName: string; name: string } {
	const [schemaName, name] = splitBaseKey(qualified);
	return { schemaName: schemaName || 'main', name };
}

/**
 * The {@link import('../planner/mutation/propagate.js').MutableViewLike}
 * structural shape for a maintained table, so DML naming it routes through the
 * same view-mutation rewrite a plain view uses (write-through to the body's
 * source). The rewrite reads only name / schemaName / selectAst / columns /
 * tags — any omitted-insert defaults ride inside `selectAst.defaults`.
 */
export function maintainedTableViewLike(table: MaintainedTableSchema): {
	readonly name: string;
	readonly schemaName: string;
	readonly selectAst: AST.QueryExpr;
	readonly columns?: ReadonlyArray<string>;
	readonly tags?: TableSchema['tags'];
	readonly noun?: string;
} {
	return {
		name: table.name,
		schemaName: table.schemaName,
		selectAst: table.derivation.selectAst,
		columns: table.derivation.columns,
		tags: table.tags,
		// Body-shape rejection diagnostics name the target by its kind (see
		// MutableViewLike.noun) so an unsupported-body MV reject reads
		// "materialized view 'm'", not "view 'm'".
		noun: 'materialized view',
	};
}
