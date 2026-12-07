import { MemoryTableModule } from '../../src/vtab/memory/module.js';
import type { MemoryTable } from '../../src/vtab/memory/table.js';
import type { Database } from '../../src/core/database.js';
import type { TableSchema } from '../../src/schema/table.js';
import type { IssuerRowSources, SchemaChangeInfo } from '../../src/vtab/module.js';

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
