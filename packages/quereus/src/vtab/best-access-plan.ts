/**
 * Modern, type-safe replacement for xBestIndex API
 * Provides better type safety, clearer intent, and extensibility for future optimizations
 */

import { quereusError } from '../common/errors.js';
import { StatusCode, type SqlValue, type Row } from '../common/types.js';
import type { LogicalType } from '../types/logical-type.js';
import { validateIndexDescriptor, type IndexDescriptor } from './index-descriptor.js';
import type { IndexColumnSchema, TableSchema } from '../schema/table.js';
import { columnNeverNullOnRead } from './capabilities.js';
import { collationRefines, normalizeCollationName } from '../util/comparison.js';

/**
 * Constraint operators that can be pushed down to virtual tables
 */
export type ConstraintOp = '=' | '>' | '>=' | '<' | '<=' | 'MATCH' | 'LIKE' | 'GLOB' | 'IS NULL' | 'IS NOT NULL' | 'IN' | 'NOT IN' | 'OR_RANGE' | 'TUPLE_IN';

/**
 * Column metadata provided to virtual tables for planning
 */
export interface ColumnMeta {
	/** Column index in the table */
	index: number;
	/** Column name */
	name: string;
	/** Logical type information */
	type: LogicalType;
	/** Whether this column is part of the primary key */
	isPrimaryKey: boolean;
	/** Whether this column has a unique constraint */
	isUnique: boolean;
}

/**
 * A single range specification within an OR_RANGE constraint.
 * Each range has optional lower and upper bounds.
 *
 * A non-literal bound arrives with `value: undefined` plus planner-side fields this type
 * does not declare. See `docs/module-authoring.md` § "Binding Capture".
 */
export interface RangeSpec {
	lower?: { op: '>=' | '>'; value: SqlValue };
	upper?: { op: '<=' | '<'; value: SqlValue };
}

/**
 * Describes an `IN` constraint whose member values are produced at execution time
 * (typically from a subquery), so the planner cannot name them. Present ⇒ `value`
 * is absent.
 *
 * A module that accepts such a constraint (`handledFilters[i] = true`, plus
 * `indexName` and `seekColumnIndexes`) promises only that it can serve the column as
 * a multi-seek on the named index. In exchange the engine promises that at `query()`
 * time the module receives an ordinary `plan=5` multi-seek `FilterInfo` — the same
 * shape a literal `IN (…)` list produces, with `1 ≤ K ≤ maxCount` seek keys — so no
 * module runtime needs to change and nothing distinguishes a runtime-derived set from
 * a hand-written list. Declining is always safe. See `docs/module-authoring.md`
 * § "Runtime-valued `IN` sets".
 */
export interface RuntimeSetSpec {
	/**
	 * Hard ceiling on the number of seek keys the engine will deliver at query() time.
	 * The engine enforces it: a larger set never reaches the module — the engine falls
	 * back to a full scan on its own.
	 */
	readonly maxCount: number;
	/**
	 * Planner's estimate of the actual count, when it has one. Advisory — a module may
	 * price against it but must still be correct for any count in `1..maxCount`. When
	 * present it is an integer in `0..maxCount` (0 meaning "probably empty").
	 *
	 * NOTE: no shipped module reads this — both price against `maxCount`, i.e. worst case.
	 * If the engine ever probes with a large ceiling for a typically tiny set, those plans
	 * will look more expensive than they are and may lose to a scan they should beat;
	 * blend `estimatedCount` into the cost (not into the safety gates) at that point.
	 */
	readonly estimatedCount?: number;
}

/**
 * A predicate constraint extracted from WHERE clause
 */
export interface PredicateConstraint {
	/** Column index this constraint applies to */
	columnIndex: number;
	/** Constraint operator */
	op: ConstraintOp;
	/** Constant value if this is a column-constant comparison */
	value?: SqlValue;
	/** Whether this constraint can be used by the virtual table */
	usable: boolean;
	/** Range specifications for OR_RANGE constraints */
	ranges?: RangeSpec[];
	/**
	 * Set only when `op === 'IN'` and the members are not known at plan time.
	 * Mutually exclusive with `value` — see {@link RuntimeSetSpec}.
	 */
	readonly runtimeSet?: RuntimeSetSpec;
	/**
	 * Normalized collation the comparison runs under at runtime (e.g. 'BINARY', 'NOCASE').
	 * Absent means BINARY. Advice for the module: the engine re-checks collation itself.
	 *
	 * An equality pins its column on an index column of collation C only when
	 * `collationRefines(collation ?? 'BINARY', C)`; a range bound is served by that index
	 * column only when the two names are equal. See docs/module-authoring.md.
	 */
	readonly collation?: string;
	/**
	 * `TUPLE_IN` only: the columns a list of whole keys constrains, in the order each tuple
	 * lists its values — at least two distinct column indexes, the first equal to
	 * `columnIndex`. The constraint matches a row when the row's values on these columns
	 * equal some tuple's, column by column (`(a = 1 and b = 2) or (a = 3 and b = 4)`). Such a
	 * constraint carries no `value`. See docs/module-authoring.md § "`TUPLE_IN`".
	 */
	readonly tupleColumns?: readonly number[];
	/**
	 * `TUPLE_IN` only: the plan-time key tuples, each parallel to `tupleColumns`. An entry is
	 * `undefined` where that component is not a literal (a parameter or an outer column);
	 * only the tuple COUNT is meaningful then. A tuple with a NULL component matches nothing.
	 */
	readonly tuples?: readonly (readonly (SqlValue | undefined)[])[];
	/**
	 * `TUPLE_IN` only: the normalized collation each column's comparison runs under, parallel
	 * to `tupleColumns`; absent means BINARY for every column. `collation` repeats the first.
	 */
	readonly tupleCollations?: readonly string[];
}

/**
 * Why `f` is not a well-formed `TUPLE_IN`, or undefined when it is one (or is not a
 * `TUPLE_IN` and carries none of its fields). See {@link PredicateConstraint.tupleColumns}.
 */
function tupleInProblem(f: PredicateConstraint): string | undefined {
	if (f.op !== 'TUPLE_IN') {
		return f.tupleColumns !== undefined || f.tuples !== undefined || f.tupleCollations !== undefined
			? `tupleColumns, tuples and tupleCollations are only valid on a 'TUPLE_IN' constraint, got '${f.op}' on column ${f.columnIndex}`
			: undefined;
	}
	const cols = f.tupleColumns;
	if (!cols || cols.length < 2) return `TUPLE_IN on column ${f.columnIndex} must list at least two tupleColumns`;
	if (new Set(cols).size !== cols.length) return `TUPLE_IN on column ${f.columnIndex} repeats a column in tupleColumns`;
	if (cols[0] !== f.columnIndex) return `TUPLE_IN columnIndex ${f.columnIndex} must equal tupleColumns[0] (${cols[0]})`;
	if (!f.tuples || f.tuples.length === 0) return `TUPLE_IN on column ${f.columnIndex} has no tuples`;
	if (f.tuples.some(t => t.length !== cols.length)) {
		return `TUPLE_IN on column ${f.columnIndex} has a tuple whose width is not ${cols.length}`;
	}
	if (f.tupleCollations !== undefined && f.tupleCollations.length !== cols.length) {
		return `TUPLE_IN on column ${f.columnIndex} has ${f.tupleCollations.length} tupleCollations for ${cols.length} columns`;
	}
	if (f.value !== undefined || f.runtimeSet !== undefined) {
		return `TUPLE_IN on column ${f.columnIndex} carries no value or runtimeSet; its keys are in tuples`;
	}
	return undefined;
}

/**
 * Number of seek keys an equality-role filter contributes at plan time, or null when
 * the filter cannot fill an equality role at all:
 *
 *   `=`                    → 1
 *   literal `IN`           → `value.length` (elements may be `undefined` for parameter
 *                            bindings — only the LENGTH is meaningful at plan time)
 *   runtime-set `IN`       → `runtimeSet.maxCount`, the WORST case; the delivered count
 *                            is anywhere in `1..maxCount`
 *   `TUPLE_IN`             → `tuples.length`, once for all of its columns (see
 *                            {@link resolveEqualityPrefix})
 *   anything else          → null
 *
 * A malformed shape — an empty literal list, a `maxCount` that is not a positive integer —
 * returns null, so a module declines it and it survives as a residual. That mirrors the
 * literal arm's long-standing non-empty-array gate and holds even when
 * {@link validateAccessPlanRequest} was never called (the store module, for one, does not
 * call it), so a bad request degrades to a scan rather than to a zero-key seek.
 *
 * For plan-time-known values this mirrors the exact predicate
 * `rule-select-access-path`'s `eqBySeekCol` uses to pick its per-column equality
 * constraint, so a module's positional claim and the rule's pick cannot disagree. The
 * runtime-set arm has no counterpart there because nothing in the planner emits
 * `runtimeSet` yet — `feat-key-set-semi-join` supplies the engine half and lowers a
 * runtime set to a literal seek-key list before the rule ever sees it.
 */
export function equalitySeekKeyCount(f: PredicateConstraint): number | null {
	if (f.op === '=') return 1;
	if (f.op === 'TUPLE_IN') return tupleInProblem(f) === undefined ? f.tuples!.length : null;
	if (f.op === 'IN') {
		if (f.runtimeSet) {
			const { maxCount } = f.runtimeSet;
			return Number.isInteger(maxCount) && maxCount > 0 ? maxCount : null;
		}
		if (Array.isArray(f.value) && (f.value as unknown[]).length > 0) {
			return (f.value as unknown[]).length;
		}
	}
	return null;
}

/**
 * True when the filter may seek more than one key — i.e. it walks the index in seek-key
 * order rather than column order, so a plan built on it cannot claim `providesOrdering`
 * over that column and is not a scan-constant.
 *
 * A well-formed runtime set is ALWAYS multi-valued here, even at `maxCount === 1`: the
 * delivered count is not knowable at plan time, and mistaking a multi-seek for a constant
 * would elide a `Sort` the plan needs. (That is the one case where this disagrees with
 * `equalitySeekKeyCount(f) > 1`; the conservative answer is the safe one.) A malformed
 * one fills no equality role at all, so it is not multi-valued either. A well-formed
 * `TUPLE_IN` is always multi-valued, and never pins any of its columns to one value.
 */
export function isMultiValueEquality(f: PredicateConstraint): boolean {
	if (f.op === 'TUPLE_IN') return equalitySeekKeyCount(f) !== null;
	if (f.op !== 'IN') return false;
	if (f.runtimeSet) return equalitySeekKeyCount(f) !== null;
	return Array.isArray(f.value) && (f.value as unknown[]).length > 1;
}

/**
 * The columns a filter constrains: a `TUPLE_IN`'s `tupleColumns`, any other filter's
 * `columnIndex`. A check that asks "does this filter touch column c" — an ordering gate
 * looking for a multi-valued equality on an ordered column, say — must ask this rather
 * than compare `columnIndex`, or it misses every `TUPLE_IN` column but the first.
 */
export function constrainedColumns(f: PredicateConstraint): readonly number[] {
	return f.op === 'TUPLE_IN' && f.tupleColumns ? f.tupleColumns : [f.columnIndex];
}

/**
 * Whether `f` fills the equality role on column `colIdx`: usable, a well-formed `=`, `IN`
 * or `TUPLE_IN` ({@link equalitySeekKeyCount}), and constraining that column.
 */
export function fillsEqualityRoleOn(f: PredicateConstraint, colIdx: number): boolean {
	return f.usable && equalitySeekKeyCount(f) !== null && constrainedColumns(f).includes(colIdx);
}

/**
 * Position in `filters` of the filter that pins column `colIdx` for an equality seek, or -1:
 * the FIRST filter that fills the equality role on it ({@link fillsEqualityRoleOn}). This is
 * the positional pick `rule-select-access-path` seeks on, so a module that claims through it
 * and the rule cannot disagree about which filter serves a column.
 */
export function equalityRoleFilterIndex(filters: readonly PredicateConstraint[], colIdx: number): number {
	return filters.findIndex(f => fillsEqualityRoleOn(f, colIdx));
}

/** The equality-pinned leading run of an index key, as {@link resolveEqualityPrefix} finds it. */
export interface EqualityPrefix {
	/** Index into `filters` of the filter pinning each leading key column, in key order; its length is the pinned prefix's. */
	readonly picks: readonly number[];
	/**
	 * Seek keys the prefix expands to: the product over the DISTINCT picked filters of
	 * {@link equalitySeekKeyCount}. A `TUPLE_IN` picked for several columns counts its tuples
	 * once — it lists whole keys, not a value per column to cross with the others.
	 */
	readonly seekKeyCount: number;
	/** Any picked filter is multi-valued ({@link isMultiValueEquality}); a `TUPLE_IN` always is. */
	readonly isMultiSeek: boolean;
	/**
	 * Every pick compares under its key column's own collation ({@link rangeServesKeyColumn}),
	 * not merely a finer one — what a prefix-range seek needs of its prefix.
	 */
	readonly collationsExact: boolean;
}

/**
 * The longest leading run of `keyColumns` pinned by equality, and what seeking it costs.
 *
 * Per key column, in key order, the pin is {@link equalityRoleFilterIndex}'s pick: the first
 * usable filter that is an `=`, a well-formed `IN`, or a `TUPLE_IN` listing the column. The
 * run stops at a column with no pick, or whose pick cannot seek it
 * ({@link equalityServesKeyColumn}, read for a `TUPLE_IN` under that column's own entry in
 * `tupleCollations`). `rule-select-access-path` makes exactly this pick per seek column.
 *
 * A `TUPLE_IN` need not have all of its columns inside the run (an index on `(a)` alone for a
 * tuple over `(a, b)`, or a column whose first pick is some other filter). Seeking the
 * tuples projected onto the pinned columns still returns every matching row, plus some that
 * do not match, so a module may claim it: the engine does not consume a partially covered
 * `TUPLE_IN` and re-checks it above the scan. That re-check leaves a filter over the scan, so
 * a module pricing against `request.limit` must price such a plan as if the `TUPLE_IN` were
 * not applied. See docs/module-authoring.md § "`TUPLE_IN`".
 */
export function resolveEqualityPrefix(
	filters: readonly PredicateConstraint[],
	keyColumns: ReadonlyArray<Pick<IndexColumnSchema, 'index' | 'collation'>>,
): EqualityPrefix {
	const picks: number[] = [];
	const counted = new Set<number>();
	let seekKeyCount = 1;
	let isMultiSeek = false;
	let collationsExact = true;
	for (const keyCol of keyColumns) {
		const i = equalityRoleFilterIndex(filters, keyCol.index);
		if (i < 0 || !equalityServesKeyColumn(filters[i], keyCol)) break;
		picks.push(i);
		if (!counted.has(i)) {
			counted.add(i);
			seekKeyCount *= equalitySeekKeyCount(filters[i])!;
		}
		if (isMultiValueEquality(filters[i])) isMultiSeek = true;
		if (!rangeServesKeyColumn(filters[i], keyCol)) collationsExact = false;
	}
	return { picks, seekKeyCount, isMultiSeek, collationsExact };
}

/** The collation a key column compares under, which is what the engine's index descriptor reads. */
function keyColumnCollation(keyCol: Pick<IndexColumnSchema, 'collation'>): string {
	return normalizeCollationName(keyCol.collation ?? 'BINARY');
}

/**
 * The normalized collation a filter's comparison on column `colIdx` runs under; a filter
 * that carries none means BINARY. A `TUPLE_IN` compares each of its columns under its own
 * entry in `tupleCollations`.
 */
export function filterCollationOn(f: PredicateConstraint, colIdx: number): string {
	if (f.op === 'TUPLE_IN') {
		const pos = f.tupleColumns?.indexOf(colIdx) ?? -1;
		if (pos >= 0) return normalizeCollationName(f.tupleCollations?.[pos] ?? 'BINARY');
	}
	return normalizeCollationName(f.collation ?? 'BINARY');
}

/**
 * Whether equality `f` may seek key column `keyCol`, and count as pinning it to one value:
 * every pair of values the predicate treats as equal, the key treats as equal too (a BINARY
 * predicate, or the key column's own collation). Exactly the equalities
 * `rule-select-access-path`'s collation cover accepts, so the engine never declines a seek
 * offered on this answer. `keyCol` is a secondary-index column or a `primaryKeyDefinition`
 * member; its `index` picks a `TUPLE_IN`'s per-column collation. See
 * docs/module-authoring.md § `PredicateConstraint.collation`.
 */
export function equalityServesKeyColumn(f: PredicateConstraint, keyCol: Pick<IndexColumnSchema, 'index' | 'collation'>): boolean {
	return collationRefines(filterCollationOn(f, keyCol.index), keyColumnCollation(keyCol));
}

/**
 * Whether range bound `f` (or an `OR_RANGE`, or an equality in a prefix-range seek's prefix)
 * may be walked on key column `keyCol`: it must compare under the key column's own collation.
 * A non-BINARY match also requires the module's runtime to filter the bounds under that
 * collation and to advertise `honorsCollatedRangeBounds`. Any other pairing walks a window
 * ordered differently from the predicate.
 */
export function rangeServesKeyColumn(f: PredicateConstraint, keyCol: Pick<IndexColumnSchema, 'index' | 'collation'>): boolean {
	return filterCollationOn(f, keyCol.index) === keyColumnCollation(keyCol);
}

/**
 * Pushed-filter operators that reject a NULL in the filtered column: every comparison and
 * IN-membership evaluates to NULL (not TRUE) against a NULL operand, and `IS NOT NULL`
 * says so outright. A row with NULL in that column therefore cannot survive the filter —
 * wherever the filter ends up being enforced.
 *
 * The set is deliberately INCOMPLETE, which costs an optimization and never correctness —
 * a missing op declines a claim that would in fact have been sound. `OR_RANGE` is a union
 * of NULL-rejecting ranges, but no shipped backend makes an ordering claim for it (the
 * memory module walks its windows in index order but does not advertise it — see
 * `buildMonotonicAdvertisement`; the store does not serve it as a seek), so listing it
 * would widen what has to be argued and buy nothing. `NOT IN`, `MATCH`,
 * `LIKE` and `GLOB` are NULL-rejecting too and could be added on demand; none of them
 * reaches an ordering claim today.
 */
const NULL_EXCLUDING_OPS: ReadonlySet<ConstraintOp> = new Set<ConstraintOp>([
	'=', 'IN', '>', '>=', '<', '<=', 'IS NOT NULL',
]);

/**
 * Truncate an ordered key's order-preserving prefix at the first column whose walk could
 * misplace NULLs. Shared by every module that turns an index (or primary-key) walk into an
 * ordering claim.
 *
 * The engine's ORDER BY places NULLs FIRST for BOTH directions — placement is absolute,
 * never direction-conditioned (`orderByNullResult`, util/comparison.ts). Both shipped
 * backends store NULL as a column's lowest value (the memory comparator ranks it lowest;
 * the store's `0x00` tag byte is lowest, bit-inverted for a DESC column), so a walk emits
 * a column's NULLs FIRST when it runs that column ascending — an ASC column walked
 * forwards, or a DESC column walked backwards — and LAST when it runs it descending. The
 * column's EFFECTIVE direction is therefore `col.desc !== reverse`, and an effectively
 * descending ordering claim is only sound when no NULL can appear in that column's
 * emitted rows:
 *
 *  - the column is declared NOT NULL — columns are NOT NULL by default in this engine, so
 *    this is the case that keeps the gate from firing on ordinary tables;
 *  - the column is pinned by this plan's own equality (`pinnedCols`) — an equality never
 *    matches NULL, and a pinned column contributes no ordering anyway;
 *  - some pushed filter on the column is NULL-excluding ({@link NULL_EXCLUDING_OPS}) —
 *    this is what keeps `where n > 5 order by n desc` fast, and it holds whether or not
 *    the module marks the filter handled: an unhandled filter is retained by the engine
 *    as a residual `Filter`, which removes the NULL rows and preserves order either way.
 *
 * `reverse` is true when the claim is served by walking the key BACKWARDS (see
 * `IndexDescriptor.reverse`). A backwards walk of a nullable ASC column is gated; a
 * backwards walk of a nullable DESC column is safe.
 *
 * `keyColumns` is `ReadonlyArray<IndexColumnSchema>` rather than a whole `IndexSchema` so
 * that a table's `primaryKeyDefinition` can be passed directly — `PrimaryKeyColumnDefinition`
 * is structurally identical (`{ index; desc?; collation? }`) and a nullable DESC primary-key
 * member is exposed by exactly the same reasoning as a secondary-index one.
 *
 * The prefix-length form is the primitive. A caller that claims a required ordering
 * VERBATIM (all or nothing, which is what both backends' request-matching paths do) wants
 * the boolean `nullSafeOrderingPrefixLength(...) === matchedLength`; truncation only
 * matters where an index's OWN ordering is advertised with no request to match.
 */
export function nullSafeOrderingPrefixLength(
	tableInfo: TableSchema,
	request: BestAccessPlanRequest,
	keyColumns: ReadonlyArray<IndexColumnSchema>,
	orderPreservingPrefix: number,
	pinnedCols: ReadonlySet<number>,
	reverse = false,
): number {
	for (let i = 0; i < orderPreservingPrefix; i++) {
		const col = keyColumns[i];
		if (!!col.desc === reverse) continue; // walked ascending: NULLs come out first
		if (columnNeverNullOnRead(tableInfo, col.index)) continue;
		if (pinnedCols.has(col.index)) continue;
		if (request.filters.some(f => f.columnIndex === col.index && NULL_EXCLUDING_OPS.has(f.op))) continue;
		return i;
	}
	return orderPreservingPrefix;
}

/**
 * Ordering specification for ORDER BY clauses
 */
export interface OrderingSpec {
	/** Column index to order by */
	columnIndex: number;
	/** True for descending order, false for ascending */
	desc: boolean;
	/** Whether NULL values should come first or last */
	nullsFirst?: boolean;
}

/**
 * Request object passed to getBestAccessPlan containing query planning information
 */
export interface BestAccessPlanRequest {
	/** Column metadata for the table */
	columns: readonly ColumnMeta[];
	/** Extracted predicate constraints from WHERE clause */
	filters: readonly PredicateConstraint[];
	/** Required ordering that ancestor nodes need (ORDER BY) */
	requiredOrdering?: readonly OrderingSpec[];
	/**
	 * LIMIT value known at plan time: a licence to PRICE against `limit + offset` rows and
	 * to choose a plan that is only worth it under that bound. It is not the place to stop.
	 *
	 * The engine populates this ONLY when it can prove that nothing between this
	 * module's scan and the LIMIT can discard a row. When the engine cannot prove that,
	 * the field is absent rather than advisory: a scan stopped early under a filter it did
	 * not claim would underproduce, and `min(c)` over a scan stopped at one row that is
	 * then filtered out would answer NULL instead of the minimum.
	 *
	 * When the engine keeps the plan it hands the bound back at run time as
	 * `FilterInfo.limit`, and that is the only stop a module may apply — never one saved
	 * from this request. Plans are cached across transactions, and a module that wraps
	 * another (the isolation layer) discards rows the engine cannot see at plan time; it
	 * has to be able to withhold the stop at `query()` time, which it cannot do to state
	 * the wrapped module kept privately. The engine also withholds it when physical
	 * selection puts a `Filter` above the scan, even one re-checking a filter this module
	 * claimed (OPT-024 in docs/invariants.md).
	 *
	 * A module pricing against this must still charge the full row count for any plan
	 * that does NOT provide the requested ordering — a Sort above it drains every row
	 * regardless of the limit. Applying the bound to only some candidate plans biases
	 * the comparison between them.
	 */
	limit?: number | null;
	/**
	 * OFFSET value known at plan time. It travels with `limit`: the bound a module prices
	 * against, and the `FilterInfo.limit` the engine stamps at run time, is
	 * `limit + offset`, because the runtime LimitOffsetNode still applies the OFFSET skip
	 * above whatever the scan emits — a bound of `limit` alone would underproduce by
	 * `offset` rows.
	 *
	 * If the module advertises `supportsOrdinalSeek` on its result, the runtime may
	 * instead hand the OFFSET over at run time as `FilterInfo.offset`, a
	 * seek-to-kth-row directive (no buffer-and-discard); the scan then emits at most
	 * `FilterInfo.limit` rows starting at the `offset`-th monotonic position.
	 */
	offset?: number | null;
	/**
	 * The planner's row-count hint, populated ONLY from `ANALYZE`-collected statistics.
	 *
	 * Three distinct spellings, and the difference is load-bearing:
	 * - `undefined` — nobody has measured this table. Every planner site that builds a
	 *   request sends this rather than substituting a constant, so a module that can size
	 *   itself (a live row count, a stored cardinality) may fill it in; one that cannot
	 *   applies its own default.
	 * - `0` — measured, and empty. Not "unknown": price against it.
	 * - `n > 0` — measured. A module must DEFER to it rather than substituting its own
	 *   count, since the rest of the plan (join ordering, cache thresholds, sort costs)
	 *   was costed from the same catalog statistics; a module quietly pricing against a
	 *   different figure makes the access path disagree with the plan around it.
	 *
	 * A snapshot from the last `ANALYZE` — rows written afterwards are invisible to it.
	 */
	estimatedRows?: number;
}

/**
 * Result object returned by getBestAccessPlan describing the chosen query plan
 */
export interface BestAccessPlanResult {
	/** Which filters were handled by the virtual table (parallel to filters array) */
	handledFilters: readonly boolean[];
	/** Optional JavaScript filter function for residual predicates */
	residualFilter?: (row: Row) => boolean;
	/** Estimated cost in arbitrary virtual CPU units */
	cost: number;
	/**
	 * Estimated number of rows this plan will return. An ESTIMATE — never a proof, and
	 * nothing in the engine reads a particular value out of it as one. A module that
	 * knows its predicate matches nothing says so with {@link provablyEmpty}.
	 */
	rows: number | undefined;
	/**
	 * Set only when the module has PROVEN that no row can satisfy the filters it
	 * claimed in `handledFilters` (e.g. `IS NULL` on a NOT NULL column). The planner
	 * replaces the entire table access with a static empty relation, so this must
	 * never be set merely because the table is empty at plan time — planning precedes
	 * execution, and a statement can write rows into a table before reading them back.
	 * Defaults to false/absent; declining is always safe.
	 *
	 * Two shapes are module bugs and {@link validateAccessPlan} REJECTS them rather
	 * than reconciling them, because silent normalization hides the bug:
	 *   - `provablyEmpty` with no filter claimed handled — a module cannot prove a
	 *     predicate unsatisfiable without claiming the predicate;
	 *   - `provablyEmpty` with `rows` anything other than 0.
	 * {@link AccessPlanBuilder.empty} builds the whole answer so neither can happen
	 * by accident.
	 */
	provablyEmpty?: boolean;
	/** Ordering guaranteed by this access plan */
	providesOrdering?: readonly OrderingSpec[];
	/** Name of the index that provides the ordering (if any) */
	orderingIndexName?: string;
	/** Name of the index chosen for filtering (e.g., '_primary_' or a secondary index name) */
	indexName?: string;
	/**
	 * Structured identity of the index named by `indexName` (or, for an ordering-only
	 * plan, by `orderingIndexName`).
	 *
	 * OPTIONAL when that name is `_primary_` or matches an index present in the table
	 * schema — the engine resolves those itself. REQUIRED when the module names the
	 * index anything else (e.g. a per-plan alias like `_primary_1`): without it the
	 * engine cannot tell a primary-key walk from a secondary-index walk, and consumers
	 * that depend on scan order (the isolation layer's overlay merge) cannot trust the
	 * plan. See `docs/module-authoring.md`.
	 */
	indexDescriptor?: IndexDescriptor;
	/** Column indexes that form the seek/range key, in order */
	seekColumnIndexes?: readonly number[];
	/**
	 * Module-enforced seek. Indexes into `request.filters` of the filters the module enforces
	 * itself, inside the index named by `indexName`, and whose comparison values it needs at
	 * run time. At query() time `FilterInfo.constraints[k]` names the column and operator of
	 * `request.filters[moduleSeekFilters[k]]` and `FilterInfo.args[k]` carries its value
	 * (argvIndex k + 1). An empty list asks for the module's own scan of `indexName` with no
	 * arguments.
	 *
	 * The engine consumes exactly these filters, in this order — it picks nothing per column —
	 * and reattaches every other handled filter above the scan. The rules
	 * {@link moduleSeekFiltersProblem} states are enforced by {@link validateAccessPlan} and by
	 * the planner. See docs/module-authoring.md § "Module-listed seek arguments".
	 */
	moduleSeekFilters?: readonly number[];
	/** Whether this plan guarantees unique rows (helps DISTINCT optimization) */
	isSet?: boolean;
	/** Free-text explanation for debugging */
	explains?: string;

	/**
	 * The access path emits rows in monotonic non-decreasing (or non-increasing,
	 * for `direction: 'desc'`) order on the named column. Stronger than
	 * `providesOrdering` because:
	 *   - it is a property of the underlying storage (not just a sort),
	 *   - the column's values are total-ordered with no gaps in coverage,
	 *   - downstream rules may rely on `between(a,b)` semantics.
	 *
	 * `strict = true` additionally guarantees no two rows share a value.
	 *
	 * `columnIndex` is the table-relative column index (0-based, into
	 * `request.columns`). The optimizer translates this into an attribute id
	 * when lifting onto the physical leaf node.
	 */
	monotonicOn?: {
		columnIndex: number;
		direction: 'asc' | 'desc';
		strict: boolean;
	};

	/**
	 * The module honours each index column's declared COLLATION when filtering and
	 * positioning a NON-equality (range / BETWEEN / prefix-range / OR_RANGE) index
	 * seek — i.e. it compares range bounds and early-terminates the walk under the
	 * index collation, not a fixed BINARY comparator.
	 *
	 * Default/absent ⇒ the access-path collation-cover analysis
	 * (`classifyConstraintCover` in `rule-select-access-path.ts`) conservatively
	 * DECLINES a non-BINARY range seek (predicate collation = index collation but not
	 * BINARY) and falls back to a scan + residual, because a BINARY bound filter over
	 * a non-BINARY-ordered window would under-fetch case/space variants.
	 *
	 * When true, that range seek is permitted whenever the predicate's effective
	 * collation equals the index collation (mirroring the equality MATCH arm). Only
	 * modules whose runtime actually threads the index collation into the bound
	 * compare may set this — the in-memory vtab does (`scan-layer.ts` /
	 * `plan-filter.ts`), and so does the store module (its post-fetch row filter
	 * `StoreTable.compareValues` compares every pushed bound under the column's
	 * declared collation via `compareSqlValues`).
	 */
	honorsCollatedRangeBounds?: boolean;

	/**
	 * The access path supports O(log N) seek to the kth row in monotonic
	 * order — i.e., LIMIT n OFFSET k can be pushed into the scan instead
	 * of buffer-and-discard. Implies `monotonicOn` is set.
	 *
	 * The vtab's query()/scan() implementation must accept an offset
	 * directive in its access-plan request when this is advertised.
	 */
	supportsOrdinalSeek?: boolean;

	/**
	 * The access path can serve as the right input to a streaming asof
	 * scan: given a left row and its match key, the vtab can position
	 * its cursor at the largest row ≤ that key in O(log avg-gap), and
	 * advance forward without re-seeking for monotonically increasing
	 * left keys. Implies `monotonicOn` is set.
	 */
	supportsAsofRight?: boolean;
}

/**
 * Builder class for constructing access plan results
 */
export class AccessPlanBuilder {
	private result: Partial<BestAccessPlanResult> = {};

	/**
	 * Create a full table scan access plan
	 */
	static fullScan(estimatedRows: number): AccessPlanBuilder {
		return new AccessPlanBuilder()
			.setCost(estimatedRows * 1.0) // Sequential scan cost
			.setRows(estimatedRows)
			.setExplanation('Full table scan');
	}

	/**
	 * Create an equality match access plan (index seek)
	 */
	static eqMatch(matchedRows: number, indexCost: number = 0.5): AccessPlanBuilder {
		return new AccessPlanBuilder()
			.setCost(indexCost + matchedRows * 0.3)
			.setRows(matchedRows)
			.setIsSet(matchedRows <= 1)
			.setExplanation('Index equality seek');
	}

	/**
	 * Create a range scan access plan
	 */
	static rangeScan(estimatedRows: number, indexCost: number = 0.3): AccessPlanBuilder {
		return new AccessPlanBuilder()
			.setCost(indexCost + estimatedRows * 0.5)
			.setRows(estimatedRows)
			.setExplanation('Index range scan');
	}

	/**
	 * Create the whole "nothing can match" answer: cost 0, rows 0, the given filter
	 * claims, and {@link BestAccessPlanResult.provablyEmpty} set. The planner deletes
	 * the table access outright on this, so build it only from a PROOF that the claimed
	 * filters are unsatisfiable — never from a table that happens to be empty right now.
	 *
	 * `handledFilters` must claim at least one filter (that is the filter being proven
	 * unsatisfiable); a claim-nothing proof is a module bug and throws here rather than
	 * waiting for {@link validateAccessPlan}, which not every module calls.
	 */
	static empty(handledFilters: readonly boolean[]): AccessPlanBuilder {
		if (!handledFilters.some(h => h)) {
			quereusError(
				'AccessPlanBuilder.empty requires at least one handled filter: a module cannot prove a predicate unsatisfiable without claiming the predicate',
				StatusCode.INTERNAL
			);
		}
		return new AccessPlanBuilder()
			.setCost(0)
			.setRows(0)
			.setHandledFilters(handledFilters)
			.setProvablyEmpty(true)
			.setExplanation('Empty result (predicate proven unsatisfiable)');
	}

	/**
	 * Set the estimated cost of this access plan
	 */
	setCost(cost: number): this {
		this.result.cost = cost;
		return this;
	}

	/**
	 * Add to the cost already set — by a static shape constructor above, or by an
	 * earlier {@link setCost}.
	 *
	 * For a module that pays a per-row term one of the standard shapes does not model:
	 * a secondary-index path resolves every index entry to its row in a second store,
	 * which {@link eqMatch} / {@link rangeScan} do not charge for. Adding to the shape's
	 * cost keeps that module from restating (and drifting from) the shape's own formula.
	 */
	addCost(delta: number): this {
		if (this.result.cost === undefined) {
			quereusError('addCost requires a cost to have been set first', StatusCode.INTERNAL);
		}
		this.result.cost += delta;
		return this;
	}

	/**
	 * Set the estimated number of rows
	 */
	setRows(rows: number | undefined): this {
		this.result.rows = rows;
		return this;
	}

	/**
	 * Declare that no row can satisfy the filters this plan claims — see
	 * {@link BestAccessPlanResult.provablyEmpty}. Prefer {@link AccessPlanBuilder.empty},
	 * which sets the whole shape (cost, rows and the flag together); this setter is for a
	 * module that already built its plan another way.
	 */
	setProvablyEmpty(provablyEmpty: boolean): this {
		this.result.provablyEmpty = provablyEmpty;
		return this;
	}

	/**
	 * Set which filters are handled by this plan
	 */
	setHandledFilters(handledFilters: readonly boolean[]): this {
		this.result.handledFilters = handledFilters;
		return this;
	}

	/**
	 * Set the ordering provided by this plan
	 */
	setOrdering(ordering: readonly OrderingSpec[]): this {
		this.result.providesOrdering = ordering;
		return this;
	}

	/**
	 * Set whether this plan produces unique rows
	 */
	setIsSet(isSet: boolean): this {
		this.result.isSet = isSet;
		return this;
	}

	/**
	 * Set an explanation for debugging
	 */
	setExplanation(explanation: string): this {
		this.result.explains = explanation;
		return this;
	}

	/**
	 * Set the index name chosen for this access plan
	 */
	setIndexName(indexName: string): this {
		this.result.indexName = indexName;
		return this;
	}

	/**
	 * Set the structured identity of the chosen index. Required when `indexName` is a
	 * per-plan alias the engine cannot resolve from the table schema.
	 */
	setIndexDescriptor(indexDescriptor: IndexDescriptor): this {
		this.result.indexDescriptor = indexDescriptor;
		return this;
	}

	/**
	 * Set the column indexes that form the seek/range key
	 */
	setSeekColumns(seekColumnIndexes: readonly number[]): this {
		this.result.seekColumnIndexes = seekColumnIndexes;
		return this;
	}

	/**
	 * Set a residual filter function
	 */
	setResidualFilter(filter: (row: Row) => boolean): this {
		this.result.residualFilter = filter;
		return this;
	}

	/**
	 * Build the final access plan result
	 */
	build(): BestAccessPlanResult {
		// Ensure required fields are set
		if (this.result.cost === undefined) {
			quereusError('Access plan cost must be set', StatusCode.INTERNAL);
		}
		if (this.result.handledFilters === undefined) {
			this.result.handledFilters = [];
		}

		return this.result as BestAccessPlanResult;
	}
}

/**
 * Validate the REQUEST the engine hands a module, before the module can improvise on a
 * shape it was never promised. Called from {@link validateAccessPlan}, so every module
 * that follows the validate-your-plan convention gets it without a second call site.
 *
 * The filter checks are on {@link RuntimeSetSpec} and on `TUPLE_IN`. A runtime set must ride
 * an `IN`, it must not carry plan-time `value`s (a module reading `value` on a runtime set
 * would seek on garbage), its ceiling must be a usable count, and an advisory
 * `estimatedCount` must fall within that ceiling — an estimate above `maxCount` describes a
 * set the engine has promised never to deliver, so it is an engine bug rather than a
 * pessimistic guess. A `TUPLE_IN` must list two or more distinct columns starting at
 * `columnIndex`, at least one tuple, every tuple as wide as the column list, a collation
 * per column if any, and no `value` or `runtimeSet`; its fields appear on no other op.
 */
export function validateAccessPlanRequest(request: BestAccessPlanRequest): void {
	// `undefined` is the legal spelling of "unknown" and every planner site sends it for a
	// never-analyzed table, so only a PRESENT value is checked. A measured `0` (analyzed,
	// empty) is valid and must survive — the module is entitled to price against it.
	if (request.estimatedRows !== undefined
		&& (!Number.isInteger(request.estimatedRows) || request.estimatedRows < 0)) {
		quereusError(
			`estimatedRows must be a non-negative integer or undefined, got ${request.estimatedRows}`,
			StatusCode.FORMAT
		);
	}

	for (const filter of request.filters) {
		const tupleProblem = tupleInProblem(filter);
		if (tupleProblem !== undefined) quereusError(tupleProblem, StatusCode.FORMAT);

		if (!filter.runtimeSet) continue;

		if (filter.op !== 'IN') {
			quereusError(
				`runtimeSet is only valid on an 'IN' constraint, got '${filter.op}' on column ${filter.columnIndex}`,
				StatusCode.FORMAT
			);
		}
		if (filter.value !== undefined) {
			quereusError(
				`runtimeSet and value are mutually exclusive (column ${filter.columnIndex}); a runtime set has no plan-time members`,
				StatusCode.FORMAT
			);
		}
		const { maxCount, estimatedCount } = filter.runtimeSet;
		if (!Number.isInteger(maxCount) || maxCount < 1) {
			quereusError(
				`runtimeSet.maxCount must be an integer >= 1, got ${maxCount} on column ${filter.columnIndex}`,
				StatusCode.FORMAT
			);
		}
		if (estimatedCount !== undefined && (!Number.isInteger(estimatedCount) || estimatedCount < 0 || estimatedCount > maxCount)) {
			quereusError(
				`runtimeSet.estimatedCount must be an integer in 0..${maxCount}, got ${estimatedCount} on column ${filter.columnIndex}`,
				StatusCode.FORMAT
			);
		}
	}
}

/** The range operators a module may list in {@link BestAccessPlanResult.moduleSeekFilters}. */
const MODULE_SEEK_RANGE_OPS: ReadonlySet<ConstraintOp> = new Set<ConstraintOp>(['<', '<=', '>', '>=']);

/**
 * Whether filter `f` may be listed in {@link BestAccessPlanResult.moduleSeekFilters}: a
 * comparison carrying one value — `=`, a range operator, or an `IN` whose literal list holds
 * exactly one element (delivered as `=`). A multi-value or runtime-set `IN`, an `OR_RANGE`,
 * a `TUPLE_IN`, and the operators that carry no single comparison value are not.
 */
function isModuleSeekFilterOp(f: PredicateConstraint): boolean {
	if (f.op === '=' || MODULE_SEEK_RANGE_OPS.has(f.op)) return true;
	return f.op === 'IN' && !f.runtimeSet && Array.isArray(f.value) && (f.value as unknown[]).length === 1;
}

/**
 * Why `result.moduleSeekFilters` breaks its contract against `filters`, or undefined when it
 * is absent or well formed. One check shared by {@link validateAccessPlan} (which throws
 * FORMAT) and the planner (which throws INTERNAL — not every module validates its own plan):
 *
 *  - it requires `indexName`, and excludes a non-empty `seekColumnIndexes`;
 *  - each entry is an integer index into `filters`, listed once, whose filter
 *    `handledFilters` claims;
 *  - each listed filter is one {@link isModuleSeekFilterOp} accepts.
 */
export function moduleSeekFiltersProblem(
	filters: readonly PredicateConstraint[],
	result: BestAccessPlanResult,
): string | undefined {
	const listed = result.moduleSeekFilters;
	if (listed === undefined) return undefined;
	if (result.indexName === undefined) return 'moduleSeekFilters requires indexName';
	if ((result.seekColumnIndexes?.length ?? 0) > 0) {
		return 'moduleSeekFilters and a non-empty seekColumnIndexes are mutually exclusive';
	}
	const seen = new Set<number>();
	for (const entry of listed) {
		if (!Number.isInteger(entry) || entry < 0 || entry >= filters.length) {
			return `moduleSeekFilters entry ${entry} is not an index into request.filters (0-${filters.length - 1})`;
		}
		if (seen.has(entry)) return `moduleSeekFilters lists filter ${entry} more than once`;
		seen.add(entry);
		if (result.handledFilters[entry] !== true) {
			return `moduleSeekFilters lists filter ${entry}, which handledFilters does not claim`;
		}
		const f = filters[entry];
		if (!isModuleSeekFilterOp(f)) {
			return `moduleSeekFilters lists filter ${entry} ('${f.op}' on column ${f.columnIndex}); `
				+ 'only =, <, <=, >, >= and a single-value IN may be listed';
		}
	}
	return undefined;
}

/**
 * Validation function for access plan results
 * Throws if the plan violates basic contracts
 *
 * `moduleName` is optional and only sharpens the error messages — pass
 * `tableInfo.vtabModuleName` where it is in scope.
 */
export function validateAccessPlan(
	request: BestAccessPlanRequest,
	result: BestAccessPlanResult,
	moduleName?: string
): void {
	validateAccessPlanRequest(request);

	const by = moduleName ? ` (module '${moduleName}')` : '';

	// Validate handledFilters array length
	if (result.handledFilters.length !== request.filters.length) {
		quereusError(
			`handledFilters length (${result.handledFilters.length}) must match filters length (${request.filters.length})`,
			StatusCode.FORMAT
		);
	}

	// Validate cost is non-negative
	if (result.cost < 0) {
		quereusError(`Access plan cost cannot be negative: ${result.cost}`, StatusCode.INTERNAL);
	}

	// Validate rows is non-negative if specified
	if (result.rows !== undefined && result.rows < 0) {
		quereusError(`Access plan rows cannot be negative: ${result.rows}`, StatusCode.INTERNAL);
	}

	// `provablyEmpty` deletes the whole table access, so the two shapes that would make it
	// a lie are module bugs, not something to reconcile: a proof that claims no predicate,
	// and a proof that also reports rows it would return. Rejecting keeps the bug at the
	// boundary where the module can still be fixed; normalizing would bury it.
	//
	// The same two conditions are what {@link provesEmpty} tests; the checks are spelled out
	// separately here only to name which one failed. Change one, change the other.
	if (result.provablyEmpty) {
		if (!result.handledFilters.some(h => h)) {
			quereusError(
				`Access plan${by} sets provablyEmpty but claims no filter as handled; a module cannot prove a predicate unsatisfiable without claiming the predicate`,
				StatusCode.INTERNAL
			);
		}
		if (result.rows !== 0) {
			quereusError(
				`Access plan${by} sets provablyEmpty but reports rows: ${result.rows}; a proven-empty plan returns 0 rows`,
				StatusCode.INTERNAL
			);
		}
	}

	// Validate ordering column indexes
	if (result.providesOrdering) {
		for (const order of result.providesOrdering) {
			if (order.columnIndex < 0 || order.columnIndex >= request.columns.length) {
				quereusError(
					`Invalid ordering column index ${order.columnIndex}, must be 0-${request.columns.length - 1}`,
					StatusCode.FORMAT
				);
			}
		}
	}

	// Whenever a plan claims `providesOrdering`, it must identify the index that
	// produces that order via `orderingIndexName`. When the same plan also drives
	// iteration via `indexName` (i.e., a seek/range plan), the two MUST refer to
	// the same index — claiming ordering from one index while iterating via
	// another silently emits rows in the wrong order. This invariant catches
	// the bug at the boundary regardless of which module emits the plan.
	if (result.providesOrdering && result.providesOrdering.length > 0) {
		if (!result.orderingIndexName) {
			quereusError(
				'providesOrdering requires orderingIndexName to identify the source index',
				StatusCode.FORMAT
			);
		}
		if (result.indexName && result.indexName !== result.orderingIndexName) {
			quereusError(
				`providesOrdering claims ordering from '${result.orderingIndexName}' but plan iterates via '${result.indexName}'; ordering can only be claimed from the same index that drives iteration`,
				StatusCode.FORMAT
			);
		}
	}

	const moduleSeekProblem = moduleSeekFiltersProblem(request.filters, result);
	if (moduleSeekProblem !== undefined) {
		quereusError(`Access plan${by}: ${moduleSeekProblem}`, StatusCode.FORMAT);
	}

	// Validate seek column indexes
	if (result.seekColumnIndexes) {
		for (const colIdx of result.seekColumnIndexes) {
			if (colIdx < 0 || colIdx >= request.columns.length) {
				quereusError(
					`Invalid seek column index ${colIdx}, must be 0-${request.columns.length - 1}`,
					StatusCode.FORMAT
				);
			}
		}
	}

	// A supplied indexDescriptor must describe the index the plan actually drives —
	// a descriptor naming a different index than `indexName` is a module bug, and
	// silently reconciling it would hand order-sensitive consumers the wrong sort key.
	if (result.indexDescriptor) {
		validateIndexDescriptor(
			result.indexDescriptor,
			result.indexName,
			result.orderingIndexName,
			request.columns.length,
		);
	}

	// Validate monotonicOn column index is in range
	if (result.monotonicOn) {
		const colIdx = result.monotonicOn.columnIndex;
		if (colIdx < 0 || colIdx >= request.columns.length) {
			quereusError(
				`Invalid monotonicOn column index ${colIdx}, must be 0-${request.columns.length - 1}`,
				StatusCode.FORMAT
			);
		}
	}

	// Validate supportsOrdinalSeek implies monotonicOn is set
	if (result.supportsOrdinalSeek && !result.monotonicOn) {
		quereusError(
			'supportsOrdinalSeek requires monotonicOn to be set',
			StatusCode.FORMAT
		);
	}

	// Validate supportsAsofRight implies monotonicOn is set
	if (result.supportsAsofRight && !result.monotonicOn) {
		quereusError(
			'supportsAsofRight requires monotonicOn to be set',
			StatusCode.FORMAT
		);
	}
}



/**
 * True when a plan carries a well-formed PROOF that nothing can match — the exact shape
 * {@link validateAccessPlan} enforces for {@link BestAccessPlanResult.provablyEmpty}:
 * the flag set, `rows: 0`, and at least one filter claimed as handled.
 *
 * The planner deletes a table access outright on this, so the test lives beside the
 * validation it mirrors rather than being restated in a rule: a module that never
 * validates its own plan (the store module does not) still cannot fold an access away
 * with a half-expressed proof.
 *
 * One claimed filter is enough — the proof is about that filter, and it holds whatever
 * the engine does with the unclaimed ones, all of which can only remove more rows.
 */
export function provesEmpty(result: BestAccessPlanResult): boolean {
	return result.provablyEmpty === true
		&& result.rows === 0
		&& result.handledFilters.some(h => h);
}
