import type { Database } from '../core/database.js';
import type { TableSchema, ForeignKeyConstraintSchema } from '../schema/table.js';
import type { ColumnSchema } from '../schema/column.js';
import type { Row, SqlValue } from '../common/types.js';
import { quoteIdentifier } from '../emit/ast-stringify.js';
import { sqlValueIdentical } from '../util/comparison.js';
import { foreignKeyColumnComparison } from '../planner/analysis/comparison-collation.js';
import { PhysicalType, type CollationResolver } from '../types/logical-type.js';
import { crossTypeCoercion } from '../types/comparison-coercion.js';

// ---------------------------------------------------------------------------
// FK column matching, shared by the per-row parent-side sites
// (`foreign-key-actions.ts`) and the per-statement key batches
// (`fk-statement-batch.ts`).
//
// Every statement those sites build binds the parent's key as a parameter
// (`<child col> = ?`), and the child-side check that admitted the child row compared
// `parent.k = NEW.ref` with both columns in play. A bare parameter carries neither
// column's collation nor its type, so each match spells out what the comparison
// would otherwise lose:
//
// - **Collation.** The bare form compares under the CHILD column's collation alone,
//   while the FK's equality resolves over BOTH columns (`foreignKeyColumnComparison`):
//   a declared NOCASE parent key vs a defaulted child column admits child `'ALICE'`
//   for parent `'alice'`. So the child operand carries the FK collation whenever it
//   differs from the child's own.
// - **Type.** The internal statement cache prepares without parameter types, so a
//   bare `?` plans untyped, and the plan-time cross-type routing (`crossTypeCoercion`,
//   types/comparison-coercion.ts) cannot see that a text child is being compared with
//   an integer parent key: `'1' = 1` compares by storage class and misses. So the
//   parameter is cast to the parent column's type whenever the two columns' types
//   differ, and the comparison routes exactly as `parent.k = NEW.ref` does.
//
// Either miss would leave a child the insert-time check admitted out of reach of
// RESTRICT and of every propagating action. The common case (matching types,
// matching or defaulted collations) keeps the bare column and the bare `?` —
// byte-identical SQL, child index still usable.
// ---------------------------------------------------------------------------

/** How a runtime-built parent-side statement matches one FK column. */
export interface FkColumnMatch {
	/** The child column as the left operand of a parent-key comparison, `collate` included when needed. */
	readonly childOperand: string;
	/** The right operand binding one parent key value: `?`, or `cast(? as <parent type>)` when the column types differ. */
	readonly keyParam: string;
	/** Collation two parent key values must be equal under to be the same key for this FK; `undefined` ⇒ value identity. */
	readonly keyEquality: string | undefined;
	/**
	 * The comparison reads the child column as stored: no `collate` on it, and the cross-type
	 * routing converts the parameter rather than the column. Only then does the match pin the
	 * child column for an index seek, and only then does an OR of whole-key matches collapse to
	 * a key-tuple seek (the extractor's collation gate and its bare-column test both refuse it).
	 */
	readonly comparesBareChildColumn: boolean;
}

// NOTE: under the store module a plain `text primary key` parent reconciles to NOCASE at
// default rank, so an ordinary text FK there resolves NOCASE and these operands carry
// `collate nocase` — a default (BINARY) index on the child column cannot serve the probe.
// If parent-side DELETE/UPDATE on store shows up slow against large child tables, index the
// child column under the FK's collation (or have the store reconcile child FK columns too).
export function fkColumnMatch(childCol: ColumnSchema, parentCol: ColumnSchema): FkColumnMatch {
	const cmp = foreignKeyColumnComparison(childCol, parentCol);
	const quoted = quoteIdentifier(childCol.name);
	const collated = cmp.childNeedsCollate ? `${quoted} collate ${quoteIdentifier(cmp.collation.toLowerCase())}` : quoted;
	return {
		childOperand: objectParentChildOperand(collated, childCol, parentCol),
		keyParam: parentKeyParam(childCol, parentCol),
		keyEquality: cmp.keyEquality,
		comparesBareChildColumn: !cmp.childNeedsCollate
			&& crossTypeCoercion(childCol.logicalType, parentCol.logicalType)?.side !== 'left',
	};
}

/**
 * The parameter a parent key value binds to: bare when the child and parent columns share a
 * logical type, else cast to the parent's, so the plan-time cross-type routing sees both
 * types. The value bound is already in the parent's stored form, so the cast only types it.
 * Compared by NAME: a schema round-tripped through persistence may hold a non-singleton type.
 * The name is spelled bare, as DDL requires of a declared type name; the `cast` target takes
 * no quoted form (the quotes stay part of the name).
 */
// NOTE: when the routing converts the CHILD side (a text child of a numeric, temporal or JSON
// parent), the child column is wrapped in a conversion and an index on it cannot serve the
// match, so each such statement scans the child table (`query_plan` of
// `x = cast(? as integer)` over an indexed text `x` shows a full scan; the reverse pair still
// seeks). If parent-side DELETE/UPDATE against large mismatched-type children shows up slow,
// declare the child column with the parent's type.
function parentKeyParam(childCol: ColumnSchema, parentCol: ColumnSchema): string {
	const parentType = parentCol.logicalType.name;
	return childCol.logicalType.name === parentType ? '?' : `cast(? as ${parentType.toLowerCase()})`;
}

/**
 * A scalar child of an object-class (JSON) parent compares JSON to JSON: the routing would
 * convert the child side anyway, but only a written `cast` tells the bind-time guard
 * (`collectScalarRequiredParams`, planner/analysis/scalar-param-usage.ts) so. Left to the
 * routing's synthetic cast, the guard reads the child as a scalar and rejects the
 * object-valued parent key.
 */
function objectParentChildOperand(operand: string, childCol: ColumnSchema, parentCol: ColumnSchema): string {
	const parentType = parentCol.logicalType;
	return parentType.physicalType === PhysicalType.OBJECT && childCol.logicalType.physicalType !== PhysicalType.OBJECT
		? `cast(${operand} as ${parentType.name.toLowerCase()})`
		: operand;
}

/** {@link fkColumnMatch} for each column of a physical FK, aligned with `fk.columns`. */
export function physicalFkColumnMatches(
	childTable: TableSchema,
	fk: ForeignKeyConstraintSchema,
	parentTable: TableSchema,
	parentColIndices: readonly number[],
): FkColumnMatch[] {
	return fk.columns.map((childIdx, i) =>
		fkColumnMatch(childTable.columns[childIdx], parentTable.columns[parentColIndices[i]]));
}

/** `<child col> = ? and …` over the FK columns, parameters in FK column order. */
export function fkMatchWhere(matches: readonly FkColumnMatch[]): string {
	return matches.map(m => `${m.childOperand} = ${m.keyParam}`).join(' and ');
}

/**
 * True when one referenced parent column's OLD and NEW values are a different key
 * for the FK — value identity, widened by the FK's key equality (see
 * `ForeignKeyColumnComparison.keyEquality`) for two strings. Under a NOCASE FK a
 * case-only re-key (`'alice'` → `'ALICE'`) is NOT a change: every child that matched
 * the old key still matches the new one, so RESTRICT must not reject it and the
 * propagating actions have nothing to propagate. Shared with the plan-time parent-side
 * check's skip (`runtime/row-constraints.ts`) so the two routes agree.
 *
 * `resolveCollation` is consulted only when the values differ and a key equality is set.
 */
export function referencedKeyValueChanged(
	oldVal: SqlValue,
	newVal: SqlValue,
	keyEquality: string | undefined,
	resolveCollation: CollationResolver,
): boolean {
	if (sqlValueIdentical(oldVal, newVal)) return false;
	if (keyEquality === undefined || typeof oldVal !== 'string' || typeof newVal !== 'string') return true;
	return resolveCollation(keyEquality)(oldVal, newVal) !== 0;
}

/**
 * The shared UPDATE short-circuit behind every parent-side RESTRICT / cascade site:
 * true when at least one of `colIndices` (aligned with `matches`) changed to a
 * different key for the FK ({@link referencedKeyValueChanged}).
 *
 * Both rows arrive in declared (stored) form: `oldRow` comes from the source scan,
 * and `newRow` was converted to declared column types by the DML emitters before
 * the executor's pre-vtab checks run (ticket `json-coerce-once-at-dml-source` —
 * this used to re-convert `newRow` per cell because it arrived raw). So the base
 * test is plain value identity.
 *
 * NOTE: every caller today supplies declared-form rows (the DML executor's converted
 * NEW row; materialized-view maintenance passes the changes `applyMaintenance`
 * reports, i.e. what the backing actually stored). A future caller that hands in a
 * RAW proposed row would see spurious "changed" on any cell conversion normalizes —
 * harmless on the cascade path, but a spurious RESTRICT error on the assert path. If
 * one appears, convert at that caller rather than re-introducing a per-cell coercion
 * here.
 */
export function anyReferencedColumnChanged(
	db: Database,
	colIndices: readonly number[],
	matches: readonly FkColumnMatch[],
	oldRow: Row,
	newRow: Row,
): boolean {
	const resolveCollation = db.getCollationResolver();
	for (let i = 0; i < colIndices.length; i++) {
		const idx = colIndices[i];
		if (referencedKeyValueChanged(oldRow[idx] as SqlValue, newRow[idx] as SqlValue, matches[i].keyEquality, resolveCollation)) {
			return true;
		}
	}
	return false;
}
