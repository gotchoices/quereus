import type { Database } from '../../src/core/database.js';
import type { SqlValue } from '../../src/common/types.js';
import { ConflictResolution } from '../../src/common/constants.js';

/**
 * Apply a row mutation directly through the vtab (`vtab.update()`) of `main.<tableName>`,
 * bypassing the DML executor — the test stand-in for an external storage write, such as the one
 * a host reports through `Database.ingestExternalRowChanges`. The memory table registers its
 * connection with the Database on first use, so the write rides the coordinated transaction (or,
 * with none active, sits in the connection's pending layer until the next coordinated commit).
 */
export async function directWrite(
	db: Database,
	tableName: string,
	op: 'insert' | 'delete',
	values: SqlValue[] | undefined,
	oldKeyValues?: SqlValue[],
): Promise<void> {
	const tableSchema = db.schemaManager.getTable('main', tableName);
	if (!tableSchema) throw new Error(`directWrite: table main.${tableName} not found`);
	const moduleInfo = db._getVtabModule(tableSchema.vtabModuleName ?? 'memory');
	if (!moduleInfo) throw new Error(`directWrite: module ${tableSchema.vtabModuleName ?? 'memory'} not registered`);
	const vtab = await moduleInfo.module.connect(
		db, moduleInfo.auxData, 'memory', 'main', tableName, {}, tableSchema);
	await vtab.update!({
		operation: op,
		values,
		oldKeyValues,
		onConflict: ConflictResolution.ABORT,
	});
}
