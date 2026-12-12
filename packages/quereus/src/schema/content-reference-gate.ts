import { QuereusError } from '../common/errors.js';
import { StatusCode } from '../common/types.js';
import type { LogicalType } from '../types/logical-type.js';
import { columnTypeSubject, requireVtabModule, type TableSchema } from './table.js';

/** What the check needs of a column. A `ColumnSchema` (schema/column.ts) satisfies it. */
export interface TypedColumn {
	readonly name: string;
	readonly logicalType: LogicalType;
}

/**
 * Refuses `operation` when `columns` holds a column of a reference type
 * ({@link LogicalType.contentReference}) and `table`'s module provides no content store. Without
 * this, a table accepts references to content it can never store or read, and the row and the
 * content it names drift apart with nothing to notice (docs/module-content-store.md § Where a
 * reference column may be declared).
 *
 * `columns` is passed rather than read off `table` because the three ALTER sites check a column
 * the table does not carry yet (or does not carry with that type). The table supplies the module
 * and the names the message quotes, so no caller can pair one table's module with another's name.
 * Safe to call before the table is registered — `SchemaManager.createTable` does, with the schema
 * it is about to create.
 *
 * Presence of the method is read BY VALUE, never with `in`: the isolation wrapper declares each
 * mirrored hook as a class field, which the build emits as an own property valued `undefined`
 * when the wrapped module lacks the hook (`quereus-isolation/src/hook-policy.ts`), so
 * `'getContentStore' in module` is true for a wrapper over a module with no store.
 *
 * The method is never CALLED. At `create table` the table does not exist yet, so there is
 * nothing to ask about; a module that keeps content for only some of its tables refuses the
 * others itself, from its own `create` or `alterTable`.
 *
 * Called only where a user declares the column or makes a derived table writable. Never on
 * catalog import, so a catalog written before the type was marked a reference type still opens.
 */
export function assertContentStoreForReferenceColumns(
	table: TableSchema,
	columns: ReadonlyArray<TypedColumn>,
	operation: string,
): void {
	const referenceColumn = columns.find(column => column.logicalType.contentReference === true);
	if (!referenceColumn) return;
	if (typeof requireVtabModule(table).getContentStore === 'function') return;

	throw new QuereusError(
		`Cannot ${operation}: ${columnTypeSubject(referenceColumn.name, table.schemaName, table.name)} has type `
			+ `'${referenceColumn.logicalType.name}', which references content kept outside the row, and module `
			+ `'${table.vtabModuleName}' provides no content store`,
		StatusCode.UNSUPPORTED,
	);
}
