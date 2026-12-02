import type { ReferencingForeignKey, SchemaManager } from '../../schema/manager.js';
import { foreignKeyReferencesAnyColumn, type TableSchema } from '../../schema/table.js';

/**
 * What one DML statement does to its target table, as far as deciding which foreign keys the
 * statement can leave unsatisfied: {@link breakableForeignKeys}' input.
 */
export type ForeignKeyWrite =
	| {
		readonly operation: 'insert';
		/** The statement can remove or re-key a stored row: a REPLACE conflict path, or an upsert `do update` arm. */
		readonly displacesRows: boolean;
	}
	| {
		readonly operation: 'update';
		/** Columns of the target the statement assigns (generated-column recomputes included). */
		readonly assignedColumns: ReadonlySet<number>;
		/** The table declares a REPLACE conflict action, so the update can evict another row. */
		readonly displacesRows: boolean;
	}
	| { readonly operation: 'delete' };

const NO_BREAKABLE_FOREIGN_KEYS: readonly ReferencingForeignKey[] = Object.freeze([]);

/**
 * The foreign keys `write` against `table` can leave with an orphan if nothing checks them, each
 * paired with the table that declares it: the list the DML executor marks unverified when the
 * statement runs without foreign-key checking (`DmlExecutorNode.breakableForeignKeys`; see
 * docs/module-capabilities.md § Constraint verification state). Computed whatever the
 * `foreign_keys` option says.
 *
 * - The table's own keys (child side): every key for an INSERT; for an UPDATE, those over an
 *   assigned column.
 * - Keys that reference the table (parent side): every one for a DELETE, and for an INSERT or
 *   UPDATE that can displace a row; otherwise, for an UPDATE, those whose parent columns it
 *   assigns.
 *
 * A self-referencing key can appear twice; marking is idempotent. The shared empty list when
 * nothing qualifies.
 */
export function breakableForeignKeys(
	schemaManager: SchemaManager,
	table: TableSchema,
	write: ForeignKeyWrite,
): readonly ReferencingForeignKey[] {
	const child = childSideBreakable(table, write);
	const parent = parentSideBreakable(schemaManager, table, write);
	if (child.length === 0) return parent;
	return parent.length === 0 ? child : [...child, ...parent];
}

function childSideBreakable(table: TableSchema, write: ForeignKeyWrite): readonly ReferencingForeignKey[] {
	const own = table.foreignKeys;
	if (!own || own.length === 0 || write.operation === 'delete') return NO_BREAKABLE_FOREIGN_KEYS;
	const assigned = write.operation === 'update' ? write.assignedColumns : undefined;
	return own
		.filter(fk => !assigned || fk.columns.some(column => assigned.has(column)))
		.map(fk => ({ childTable: table, fk }));
}

function parentSideBreakable(schemaManager: SchemaManager, table: TableSchema, write: ForeignKeyWrite): readonly ReferencingForeignKey[] {
	const inbound = schemaManager.getReferencingForeignKeys(table.schemaName, table.name);
	if (inbound.length === 0 || write.operation === 'delete') return inbound;
	if (write.displacesRows) return inbound;
	if (write.operation === 'insert') return NO_BREAKABLE_FOREIGN_KEYS;
	return inbound.filter(({ fk }) => foreignKeyReferencesAnyColumn(fk, table, write.assignedColumns));
}
