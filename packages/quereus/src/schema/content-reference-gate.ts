import { QuereusError } from '../common/errors.js';
import { StatusCode } from '../common/types.js';
import type { LogicalType } from '../types/logical-type.js';
import type { AnyVirtualTableModule } from '../vtab/module.js';
import { columnTypeSubject } from './table.js';

/** What the check needs of a column. {@link import('./column.js').ColumnSchema} satisfies it. */
export interface TypedColumn {
	readonly name: string;
	readonly logicalType: LogicalType;
}

/**
 * Refuses `operation` when `columns` holds a column of a reference type
 * ({@link LogicalType.contentReference}) and `module` provides no content store. Without this,
 * a table accepts references to content it can never store or read, and the row and the content
 * it names drift apart with nothing to notice (docs/module-content-store.md § Where a reference
 * column may be declared).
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
	module: AnyVirtualTableModule,
	moduleName: string,
	schemaName: string,
	tableName: string,
	columns: ReadonlyArray<TypedColumn>,
	operation: string,
): void {
	if (typeof module.getContentStore === 'function') return;

	const referenceColumn = columns.find(column => column.logicalType.contentReference === true);
	if (!referenceColumn) return;

	throw new QuereusError(
		`Cannot ${operation}: ${columnTypeSubject(referenceColumn.name, schemaName, tableName)} has type `
			+ `'${referenceColumn.logicalType.name}', which references content kept outside the row, and module `
			+ `'${moduleName}' provides no content store`,
		StatusCode.UNSUPPORTED,
	);
}
