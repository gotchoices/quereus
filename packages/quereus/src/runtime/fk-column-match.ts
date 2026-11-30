import type { Database } from '../core/database.js';
import type { TableSchema, ForeignKeyConstraintSchema } from '../schema/table.js';
import type { ColumnSchema } from '../schema/column.js';
import type { Row, SqlValue } from '../common/types.js';
import { quoteIdentifier } from '../emit/ast-stringify.js';
import { sqlValueIdentical } from '../util/comparison.js';
import { foreignKeyColumnComparison } from '../planner/analysis/comparison-collation.js';
import type { CollationResolver } from '../types/logical-type.js';

// ---------------------------------------------------------------------------
// FK column matching, shared by the per-row parent-side sites
// (`foreign-key-actions.ts`) and the per-statement key batches
// (`fk-statement-batch.ts`).
//
// Every statement those sites build binds the parent's key as a parameter
// (`<child col> = ?`), and a parameter carries no collation — so the bare form
// compares under the CHILD column's collation alone. The FK's equality resolves
// over BOTH columns (`foreignKeyColumnComparison`), which is what the child-side
// check used to admit the child row: a declared NOCASE parent key vs a defaulted
// child column admits child `'ALICE'` for parent `'alice'`. A bare probe would miss
// that child and orphan it, so the operand spells the FK collation out whenever it
// differs from the child's own. The common case (matching or defaulted collations)
// keeps the bare column — byte-identical SQL, child index still usable.
// ---------------------------------------------------------------------------

/** How a runtime-built parent-side statement matches one FK column. */
export interface FkColumnMatch {
	/** The child column as the left operand of `= ?` / `in (?, …)`, `collate` included when needed. */
	readonly childOperand: string;
	/** Collation two parent key values must be equal under to be the same key for this FK; `undefined` ⇒ value identity. */
	readonly keyEquality: string | undefined;
}

// NOTE: under the store module a plain `text primary key` parent reconciles to NOCASE at
// default rank, so an ordinary text FK there resolves NOCASE and these operands carry
// `collate nocase` — a default (BINARY) index on the child column cannot serve the probe.
// If parent-side DELETE/UPDATE on store shows up slow against large child tables, index the
// child column under the FK's collation (or have the store reconcile child FK columns too).
export function fkColumnMatch(childCol: ColumnSchema, parentCol: ColumnSchema): FkColumnMatch {
	const cmp = foreignKeyColumnComparison(childCol, parentCol);
	const quoted = quoteIdentifier(childCol.name);
	return {
		childOperand: cmp.childNeedsCollate ? `${quoted} collate ${quoteIdentifier(cmp.collation.toLowerCase())}` : quoted,
		keyEquality: cmp.keyEquality,
	};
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
	return matches.map(m => `${m.childOperand} = ?`).join(' and ');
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
