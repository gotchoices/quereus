import { MemoryTableModule } from '../../src/vtab/memory/module.js';
import type { MemoryTable } from '../../src/vtab/memory/table.js';
import type { Database } from '../../src/core/database.js';
import { buildColumnIndexMap, columnDefToSchema, type TableSchema } from '../../src/schema/table.js';
import type { IssuerRowSources, SchemaChangeInfo } from '../../src/vtab/module.js';
import type { ModuleCapabilities } from '../../src/vtab/capabilities.js';
import type { ColumnDef } from '../../src/parser/ast.js';
import { tryFoldLiteral } from '../../src/parser/utils.js';

/** Which constraint kinds {@link UnverifiedMemoryModule} marks; every kind a flag leaves out is marked. */
export interface UnverifiedKinds {
	readonly notNull?: boolean;
	readonly checks?: boolean;
	readonly foreignKeys?: boolean;
}

/**
 * A memory module that cannot say anything more precise about its stored rows than "not known to
 * satisfy": every NOT NULL column, CHECK and foreign key of each table schema its `create` and
 * `alterTable` hand the engine is marked unverified (only the kinds `kinds` leaves on). It stands
 * in for a module that may hold rows violating any constraint it declares, stated per constraint
 * (docs/module-capabilities.md § Constraint verification state). Storage is the memory module's
 * own; only its answers are marked.
 */
export class UnverifiedMemoryModule extends MemoryTableModule {
	constructor(private readonly kinds: UnverifiedKinds = {}) {
		super();
	}

	override async create(db: Database, tableSchema: TableSchema): Promise<MemoryTable> {
		return super.create(db, markUnverified(tableSchema, this.kinds));
	}

	override async alterTable(db: Database, schemaName: string, tableName: string, change: SchemaChangeInfo, rows?: IssuerRowSources): Promise<TableSchema> {
		return markUnverified(await super.alterTable(db, schemaName, tableName, change, rows), this.kinds);
	}
}

/** `table` with every NOT NULL column, CHECK and foreign key of the kinds `kinds` leaves on marked unverified. */
export function markUnverified(table: TableSchema, kinds: UnverifiedKinds = {}): TableSchema {
	const { notNull = true, checks = true, foreignKeys = true } = kinds;
	return Object.freeze({
		...table,
		columns: notNull
			? Object.freeze(table.columns.map(c => c.notNull ? { ...c, notNullUnverified: true } : c))
			: table.columns,
		checkConstraints: checks
			? Object.freeze(table.checkConstraints.map(c => ({ ...c, unverified: true as const })))
			: table.checkConstraints,
		foreignKeys: foreignKeys && table.foreignKeys
			? Object.freeze(table.foreignKeys.map(fk => ({ ...fk, unverified: true as const })))
			: table.foreignKeys,
	});
}

type AddColumnChange = Extract<SchemaChangeInfo, { type: 'addColumn' }>;

/**
 * A structurally-total memory module: it advertises `delegatesNotNullBackfill` and, for
 * `alter table … add column` of a NOT NULL column with no value source, carries the existing rows
 * forward with NULL there instead of rejecting the add. It relaxes the column to nullable when
 * delegating to the base manager (so the manager's own backfill does not reject), then answers
 * with the declared NOT NULL marked unverified (`notNullUnverified`) — the module enforces NOT NULL
 * on writes from now on but cannot vouch for the rows it carried forward. Likewise
 * `alter column … set not null` on a nullable column declares NOT NULL without scanning the stored
 * rows, and answers it unverified. Every other change, and every column a `create` declares, is the
 * memory module's own and verified.
 *
 * The ways to get a real stored NULL in a declared NOT NULL column: create the table without the
 * column, insert rows, add the column, then fill the rows that should have a value; or declare the
 * column nullable, insert the NULL, then `set not null` (the one way for a primary-key column).
 *
 * Nullability is RESOLVED through `columnDefToSchema`, not read off the statement text: under the
 * shipped `default_column_nullability = 'not_null'` a bare `add column tier text` is already
 * mandatory, so scanning for a literal `not null` would skip the relaxation and let the base
 * manager reject the add the capability exists to permit. This mirrors the engine's own gate in
 * `runAddColumn`.
 */
export class TotalMemoryModule extends MemoryTableModule {
	override getCapabilities(): ModuleCapabilities {
		return { ...super.getCapabilities(), delegatesNotNullBackfill: true };
	}

	override async alterTable(db: Database, schemaName: string, tableName: string, change: SchemaChangeInfo, rows?: IssuerRowSources): Promise<TableSchema> {
		if (change.type === 'addColumn') return this.addColumnUnfilled(db, schemaName, tableName, change, rows);
		if (change.type === 'alterColumn' && change.setNotNull === true) {
			const live = db.schemaManager.getTable(schemaName, tableName);
			const column = live?.columns.find(c => c.name.toLowerCase() === change.columnName.toLowerCase());
			// The memory table keeps its own nullable copy of the column: conservative, and forward
			// writes enforce NOT NULL from the registered schema.
			if (live && column && !column.notNull) return withNotNullUnverified(live, column.name);
		}
		return super.alterTable(db, schemaName, tableName, change, rows);
	}

	private async addColumnUnfilled(db: Database, schemaName: string, tableName: string, change: AddColumnChange, rows?: IssuerRowSources): Promise<TableSchema> {
		const { columnDef } = change;
		const defaultNotNull = db.options.getStringOption('default_column_nullability') === 'not_null';
		const resolvedNotNull = columnDefToSchema(columnDef, defaultNotNull).notNull;
		if (!resolvedNotNull || hasValueSource(columnDef)) return super.alterTable(db, schemaName, tableName, change, rows);

		const relaxed: ColumnDef = {
			...columnDef,
			constraints: [...(columnDef.constraints ?? []).filter(c => c.type !== 'notNull'), { type: 'null' }],
		};
		const schema = await super.alterTable(db, schemaName, tableName, { type: 'addColumn', columnDef: relaxed }, rows);
		return withNotNullUnverified(schema, columnDef.name);
	}
}

/** `schema` with column `name` declared NOT NULL and marked unverified. */
function withNotNullUnverified(schema: TableSchema, name: string): TableSchema {
	const target = name.toLowerCase();
	const columns = schema.columns.map(c => c.name.toLowerCase() === target ? { ...c, notNull: true, notNullUnverified: true } : c);
	return Object.freeze({ ...schema, columns: Object.freeze(columns), columnIndexMap: buildColumnIndexMap(columns) });
}

/**
 * Whether the column definition carries something that can fill an existing row: a `GENERATED
 * ALWAYS AS` expression, or a DEFAULT that is not literally NULL (a non-foldable one arrives as a
 * per-row evaluator and counts; `default null` does not, since NULL is exactly what a mandatory
 * column forbids).
 */
function hasValueSource(columnDef: ColumnDef): boolean {
	const constraints = columnDef.constraints ?? [];
	if (constraints.some(c => c.type === 'generated')) return true;
	const defaultExpr = constraints.find(c => c.type === 'default')?.expr;
	return defaultExpr !== undefined && tryFoldLiteral(defaultExpr) !== null;
}
