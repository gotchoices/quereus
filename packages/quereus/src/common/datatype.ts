import type { Expression } from "../parser/ast.js";
import type { DeepReadonly } from "./types.js";
import type { LogicalType } from "../types/logical-type.js";

export type TypeClass = 'scalar' | 'relation' | 'list' | 'void';

/**
 * Provenance of a {@link ScalarType}'s `collationName`, ranked for comparison
 * resolution (see `planner/analysis/comparison-collation.ts`):
 * - `'explicit'` — a `COLLATE` expression (CollateNode) demanded it.
 * - `'declared'` — a column declared with an explicit `COLLATE` clause
 *   (`ColumnSchema.collationExplicit`).
 * - `'default'`  — a defaulted column collation (session `default_collation`,
 *   store-module reconcile, or the engine BINARY default).
 */
export type CollationSource = 'explicit' | 'declared' | 'default';

export type BaseType = DeepReadonly<{
	typeClass: TypeClass;
}>

/**
 * Type information for scalar values.
 * This is used to determine the type of a scalar value, e.g., for a column reference or a literal.
 */
export type ScalarType = DeepReadonly<BaseType & {
	typeClass: 'scalar';
	/** The logical type defining semantics and behavior */
	logicalType: LogicalType;
	/** The optional collation name of the scalar value. */
	collationName?: string;
	/** Provenance of `collationName`; absent means unknown/derived (treated as `'default'`). */
	collationSource?: CollationSource;
	/** If nullable, null values are allowed and may be encountered in inference contexts too. */
	nullable: boolean;
	/**
	 * Set only together with `nullable: true`: the value is declared NOT NULL at its source, and
	 * it is nullable only because the stored rows are not verified against that declaration.
	 * Ignored when `nullable` is false. Absent ⇒ no such declaration.
	 *
	 * No planner conclusion reads this field; they read `nullable` alone. A site that wrongly
	 * keeps it can only make a NOT NULL declaration compared against it pass (and the column
	 * derived that way is itself nullable to the planner); a site that wrongly drops it only
	 * makes that comparison stricter. Neither changes a query answer. Read and write it only
	 * through the helpers below. See docs/types-inference.md § Declared and verified nullability.
	 */
	declaredNotNull?: boolean;
	/** Indicates that it is inferred const, computed, or otherwise immutable.  Missing assumes false. */
	isReadOnly?: boolean;
	/** TODO: Based on integrity constraints, in some cases we can know of further restrictions on the set of values, which may enabled certain optimizations. */
	//constraints?: ReadonlyArray<ColumnConstraint>;
}>

export type ColumnDef = {
	name: string;
	type: ScalarType;
	/** The optional default value for the column. */
	default?: Expression;
	/** If true, the column is generated, not stored.  Absent = false. */
	generated?: boolean;
}

export type ColRef = {
	index: number;
	/** If true, the column is sorted in descending order.  Absent = false. */
	desc?: boolean;
}
/**
 * Type information for relations.
 * This is used to determine the type of a relation, e.g., for a table or a subquery.
 * Foreign keys and externally referencing constraints are not part of the relation type as they are essentially database level.
 */
export type RelationType = DeepReadonly<BaseType & {
	typeClass: 'relation';
	isReadOnly: boolean;
	/**
	 * If true, this relation is guaranteed to be a set (no duplicate rows).
	 * If false, this relation could be a bag (duplicate rows possible).
	 * This affects how certain operations (like sorting) handle the data.
	 */
	isSet: boolean;
	columns: ColumnDef[];
	/** The unique keys of the relation (the primary key is arbitrarily the first one).
	 * Note that these may or may not be supported by indexes (normally they are), but by definition are unique.
	 * An empty key means the relation can have exactly 0 or 1 rows (TableDum and TableDee respectively).
	 */
	keys: ColRef[][];
	/** The row constraints of the relation - limited to the relation itself. */
	rowConstraints: { name?: string, expr: Expression }[];
}>

export type ListType = DeepReadonly<BaseType & {
	typeClass: 'list';
}>

export type VoidType = DeepReadonly<BaseType & {
	typeClass: 'void';
}>

export function isRelationType(type: BaseType): type is RelationType {
	return type.typeClass === 'relation';
}

export function isScalarType(type: BaseType): type is ScalarType {
	return type.typeClass === 'scalar';
}

export function isListType(type: BaseType): type is ListType {
	return type.typeClass === 'list';
}

/** Both readings of a value's nullability: `nullable` (verified) and `declaredNotNull` (the obligation). */
export type NullabilityState = {
	readonly nullable: boolean;
	readonly declaredNotNull?: boolean;
};

/** Whether the value's source declares it NOT NULL, verified or not: what a declaration is compared against. */
export function declaresNotNull(state: NullabilityState): boolean {
	return !state.nullable || state.declaredNotNull === true;
}

/** Whether the value is declared NOT NULL but nullable because its stored rows are unverified. */
export function isUnverifiedNotNull(state: NullabilityState): boolean {
	return state.nullable && state.declaredNotNull === true;
}

/**
 * The type made nullable by the query's structure (the padded side of an outer join, a scalar
 * subquery that may find no row): NULL there breaks no declaration, so the obligation goes too.
 * Returns `type` itself when it already is plainly nullable.
 */
export function nullSupplied(type: ScalarType): ScalarType {
	return withNullability(type, { nullable: true });
}

/**
 * `type` without a declared-unverified NOT NULL, its `nullable` unchanged: for a type that comes
 * from somewhere other than a table column read (a function's registered or inferred type), which
 * may not create the state. Returns `type` itself when it carries no mark.
 */
export function withoutDeclaredNotNull(type: ScalarType): ScalarType {
	return withNullability(type, { nullable: type.nullable });
}

/**
 * `type` with both readings replaced by `state` (`declaredNotNull` counts only when `state` is
 * nullable). Returns `type` itself when nothing changes.
 */
export function withNullability(type: ScalarType, state: NullabilityState): ScalarType {
	const declared = isUnverifiedNotNull(state);
	if (type.nullable === state.nullable && (!state.nullable || isUnverifiedNotNull(type) === declared)) {
		return type;
	}
	const { declaredNotNull: _replaced, ...rest } = type;
	return declared ? { ...rest, nullable: true, declaredNotNull: true } : { ...rest, nullable: state.nullable };
}

/** `type` read as its declaration requires: a declared-unverified NOT NULL reads not null. */
export function declaredReading(type: ScalarType): ScalarType {
	return isUnverifiedNotNull(type) ? withNullability(type, { nullable: false }) : type;
}

/**
 * Runs an expression's one type inference under both readings of its operands. The result is
 * the verified run's, marked declared-unverified when the run with every unverified operand read
 * as not null (`declaredReading`) is not nullable: the expression can then be NULL only because
 * a declaration is unverified. Runs `infer` once when no operand is unverified or the verified
 * run is already not nullable. `infer` must not read `declaredNotNull`.
 */
export function inferUnderBothReadings(
	operandTypes: readonly ScalarType[],
	infer: (types: readonly ScalarType[]) => ScalarType,
): ScalarType {
	const verified = infer(operandTypes);
	if (!verified.nullable || !operandTypes.some(isUnverifiedNotNull)) return verified;
	const declared = infer(operandTypes.map(declaredReading));
	return withNullability(verified, { nullable: true, declaredNotNull: !declared.nullable });
}

/**
 * The nullability of a value that may come from either input (set operations, VALUES rows, a
 * merged key): nullable when either is, and declared NOT NULL only when both are.
 */
export function mergeNullability(a: NullabilityState, b: NullabilityState): NullabilityState {
	const nullable = a.nullable || b.nullable;
	return nullable && declaresNotNull(a) && declaresNotNull(b)
		? { nullable, declaredNotNull: true }
		: { nullable };
}
