import type { Database } from '../core/database.js';
import { QuereusError } from '../common/errors.js';
import { StatusCode, type SqlValue } from '../common/types.js';
import type { ColumnSchema } from './column.js';
import { buildColumnIndexMap, type TableSchema } from './table.js';
import { normalizeBackingModuleName } from './view.js';

/** The table a {@link ColumnNormalizer} is asked about. It need not exist. */
export interface ColumnsToCreate {
	schemaName: string;
	/** Absent ⇒ `memory`. */
	moduleName?: string;
	moduleArgs?: Readonly<Record<string, SqlValue>>;
	columns: ReadonlyArray<ColumnSchema>;
	/** The physical key the module would be handed. */
	primaryKey: ReadonlyArray<{ index: number; desc: boolean }>;
}

/** {@link normalizeColumnsForCreate} bound to a database, for callers that hold none. */
export type ColumnNormalizer = (table: ColumnsToCreate) => ReadonlyArray<ColumnSchema>;

/**
 * The columns `table` would have if its module created it now
 * ({@link VirtualTableModule.normalizeCreateSchema}), positionally aligned with
 * `table.columns`. Creates nothing. A column the module leaves alone is the caller's own
 * object, and the array is the caller's own when the module rewrites none.
 *
 * Identity for a module without the hook, and for one that is not registered: reporting that
 * belongs to whoever goes on to use the module.
 */
export function normalizeColumnsForCreate(db: Database, table: ColumnsToCreate): ReadonlyArray<ColumnSchema> {
	const moduleName = normalizeBackingModuleName(table.moduleName);
	const module = db.schemaManager.getModule(moduleName)?.module;
	if (!module?.normalizeCreateSchema) return table.columns;

	// Copies: the contract says the hook is pure, but one that mutated a column in place would
	// otherwise corrupt the caller's.
	const probeColumns: ColumnSchema[] = table.columns.map(c => ({ ...c }));
	const probe: TableSchema = {
		name: '<create normalization probe>',
		schemaName: table.schemaName,
		columns: probeColumns,
		columnIndexMap: buildColumnIndexMap(probeColumns),
		primaryKeyDefinition: table.primaryKey.map(pk => ({
			index: pk.index,
			desc: pk.desc,
			collation: probeColumns[pk.index]?.collation,
		})),
		checkConstraints: [],
		vtabModule: module,
		vtabModuleName: moduleName,
		vtabArgs: table.moduleArgs ? { ...table.moduleArgs } : {},
		isView: false,
	};

	const normalized = module.normalizeCreateSchema(probe).columns;
	if (normalized === probe.columns) return table.columns;
	assertSameColumns(moduleName, table.columns, normalized);
	return normalized.map((col, i) => col === probeColumns[i] ? table.columns[i] : col);
}

/**
 * A reshape is a contract violation, not a difference to report: the hook may only adjust
 * per-column attributes the module owns physically. Fail loud rather than let a misbehaving
 * module silently redefine a table's column list.
 */
function assertSameColumns(
	moduleName: string,
	asked: ReadonlyArray<ColumnSchema>,
	answered: ReadonlyArray<ColumnSchema>,
): void {
	if (answered.length !== asked.length) {
		throw new QuereusError(
			`module '${moduleName}' normalizeCreateSchema changed the column count `
				+ `(${asked.length} → ${answered.length}); it may only adjust per-column attributes`,
			StatusCode.INTERNAL,
		);
	}
	for (let i = 0; i < asked.length; i++) {
		if (answered[i].name !== asked[i].name) {
			throw new QuereusError(
				`module '${moduleName}' normalizeCreateSchema renamed or reordered column ${i} `
					+ `('${asked[i].name}' → '${answered[i].name}'); it may only adjust per-column attributes`,
				StatusCode.INTERNAL,
			);
		}
	}
}
