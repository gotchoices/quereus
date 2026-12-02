import { QuereusError } from '../common/errors.js';
import { StatusCode } from '../common/types.js';
import type { ColumnSchema } from './column.js';
import type { TableSchema } from './table.js';

/**
 * Which constraints of one table are known to hold over the rows stored now — the input of
 * `SchemaManager.setConstraintVerification`. See docs/module-capabilities.md
 * § Constraint verification state.
 */
export interface ConstraintVerificationChange {
	/** Column name → `true` (verified) or `false` (unverified). Unnamed columns keep their state. */
	notNull?: Readonly<Record<string, boolean>>;
}

/**
 * The columns of `table` after `change`, or `undefined` when nothing differs from the current
 * state. Only a changed column is a new object; the rest are the table's own. Mutates nothing.
 *
 * @throws QuereusError (`MISUSE`) when a named column does not exist or is not declared NOT NULL:
 *   verifying a constraint that is not declared is a caller bug.
 */
export function columnsAfterVerificationChange(
	table: TableSchema,
	change: ConstraintVerificationChange,
): ReadonlyArray<ColumnSchema> | undefined {
	const next = [...table.columns];
	let changed = false;
	for (const [name, verified] of Object.entries(change.notNull ?? {})) {
		const index = requireDeclaredNotNullColumn(table, name);
		const column = next[index];
		if ((column.notNullUnverified !== true) === verified) continue;
		next[index] = withNotNullVerification(column, verified);
		changed = true;
	}
	return changed ? Object.freeze(next) : undefined;
}

function requireDeclaredNotNullColumn(table: TableSchema, name: string): number {
	const index = table.columnIndexMap.get(name.toLowerCase());
	if (index === undefined) {
		throw new QuereusError(`Cannot set NOT NULL verification: column '${name}' not found in table '${table.schemaName}.${table.name}'`, StatusCode.MISUSE);
	}
	if (!table.columns[index].notNull) {
		throw new QuereusError(`Cannot set NOT NULL verification: column '${table.columns[index].name}' of table '${table.schemaName}.${table.name}' is not declared NOT NULL`, StatusCode.MISUSE);
	}
	return index;
}

/** A copy of `column` in the given state; a verified column carries no field at all (absent ⇒ verified). */
function withNotNullVerification(column: ColumnSchema, verified: boolean): ColumnSchema {
	if (!verified) return { ...column, notNullUnverified: true };
	const { notNullUnverified: _dropped, ...rest } = column;
	return rest;
}
