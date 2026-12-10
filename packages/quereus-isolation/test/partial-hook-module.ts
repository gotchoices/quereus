/**
 * A backend module that stores rows in memory but can be built MISSING chosen optional hooks —
 * the stand-in for a third-party backend that cannot create an index, or cannot alter a table.
 *
 * Storage delegates to an inner `MemoryTableModule`, but the returned object is NOT a
 * `MemoryTableModule` (nor a subclass), so the engine's memory-specific ALTER PRIMARY KEY fast
 * paths are not mistakenly taken and `omit` really is the module's surface.
 *
 * `packages/quereus/test/no-alter-module.ts` is the engine package's equivalent; it lives in
 * that package's test directory and cannot be imported from here, and it omits a fixed set of
 * hooks rather than a named one.
 *
 * **The table proxy.** `MemoryTable` instances carry `createIndex` / `dropIndex` of their own,
 * and `IsolationModule` prefers the connected table INSTANCE's hook over the module-level one.
 * So when a module-level index hook is omitted, each table is served through a `Proxy` that
 * hides the matching instance hook too — otherwise the wrapper really builds the index through
 * the instance and the case under test is never reached. Pass `keepInstanceIndexHooks` for the
 * opposite shape: a backend whose MODULE lacks the hook while its TABLES have one, which bare
 * refuses, since the engine only ever reads the module-level hook.
 */

import { MemoryTableModule } from '@quereus/quereus';
import type { Database, SqlValue, TableSchema, VirtualTable } from '@quereus/quereus';
import type { IsolationModuleConfig } from '../src/index.js';

/** What `Database.registerModule` and `IsolationModule`'s `underlying` both accept. */
export type BackendModule = IsolationModuleConfig['underlying'];

/** Optional module members `makePartialHookModule` can omit. */
export type OmittableHook = 'createIndex' | 'dropIndex' | 'alterTable' | 'renameTable';

export interface PartialHookModuleOptions {
	/** Module-level hooks to leave out. */
	omit?: readonly OmittableHook[];
	/**
	 * Keep each table's instance-level `createIndex` / `dropIndex` even when the module-level
	 * hook is omitted. Default `false` — the instance hooks are hidden to match the module.
	 */
	keepInstanceIndexHooks?: boolean;
}

/** Hides `names` from `table`, so `table.createIndex` and friends read as `undefined`. */
function withHiddenMembers(table: VirtualTable, names: readonly string[]): VirtualTable {
	const hidden = new Set<string>(names);
	return new Proxy(table, {
		get: (target, prop, receiver) =>
			typeof prop === 'string' && hidden.has(prop) ? undefined : Reflect.get(target, prop, receiver),
		has: (target, prop) =>
			typeof prop === 'string' && hidden.has(prop) ? false : Reflect.has(target, prop),
	}) as VirtualTable;
}

export function makePartialHookModule(opts: PartialHookModuleOptions = {}): BackendModule {
	const inner = new MemoryTableModule();
	const omit = new Set<OmittableHook>(opts.omit ?? []);
	const has = (hook: OmittableHook) => !omit.has(hook);

	const hiddenOnTable = opts.keepInstanceIndexHooks
		? []
		: (['createIndex', 'dropIndex'] as const).filter(hook => omit.has(hook));
	const serve = (table: VirtualTable) =>
		hiddenOnTable.length === 0 ? table : withHiddenMembers(table, hiddenOnTable);

	return {
		concurrencyMode: inner.concurrencyMode,
		create: async (db: Database, tableSchema: TableSchema) => serve(await inner.create(db, tableSchema)),
		connect: async (...args: Parameters<MemoryTableModule['connect']>) => serve(await inner.connect(...args)),
		destroy: inner.destroy.bind(inner),
		getCapabilities: inner.getCapabilities.bind(inner),
		getBestAccessPlan: inner.getBestAccessPlan.bind(inner),
		...(has('renameTable') ? { renameTable: inner.renameTable.bind(inner) } : {}),
		...(has('createIndex') ? { createIndex: inner.createIndex.bind(inner) } : {}),
		...(has('dropIndex') ? { dropIndex: inner.dropIndex.bind(inner) } : {}),
		...(has('alterTable') ? { alterTable: inner.alterTable.bind(inner) } : {}),
	};
}

/**
 * A backend whose storage does NOT depend on the table name: every table is filed under the
 * value of its `store` module argument (`create table t (…) using m(store = 's1')`), so a
 * rename needs no work from the module and omitting `renameTable` is correct, not a defect.
 *
 * It is the fixture for the half of the wrapper's rename bookkeeping that must still run when
 * the backend has no `renameTable` — the engine then performs a catalog-only rename and never
 * calls that hook, so `IsolationModule.finalizeRename` is the only place left to re-key the
 * wrapper's own name-keyed maps.
 *
 * Storage delegates to an inner `MemoryTableModule` addressed under the store name instead of
 * the table name; as in {@link makePartialHookModule} the returned object is not a
 * `MemoryTableModule`, so the engine's memory-specific fast paths are not taken. `alterTable`
 * forwards under the same translation and restores the caller's table name on the schema it
 * returns — the engine registers that schema, and handing back the store name would rename the
 * table to it.
 */
export function makeNameIndependentModule(): BackendModule {
	const inner = new MemoryTableModule();

	const storeOf = (args: Record<string, SqlValue> | undefined, where: string): string => {
		const store = args?.store;
		if (typeof store !== 'string') {
			throw new Error(`name-independent test backend: ${where} has no 'store' module argument`);
		}
		return store;
	};
	/** The store name for a table the catalog already holds (`destroy` / `alterTable`). */
	const storeOfTable = (db: Database, schemaName: string, tableName: string): string =>
		storeOf(db.schemaManager.getTable(schemaName, tableName)?.vtabArgs, `'${schemaName}.${tableName}'`);

	return {
		concurrencyMode: inner.concurrencyMode,
		create: (db: Database, tableSchema: TableSchema) =>
			inner.create(db, { ...tableSchema, name: storeOf(tableSchema.vtabArgs, `'${tableSchema.name}'`) }),
		connect: (db, pAux, moduleName, schemaName, tableName, options, tableSchema) => {
			const store = storeOf(options as Record<string, SqlValue>, `connect of '${schemaName}.${tableName}'`);
			return inner.connect(db, pAux, moduleName, schemaName, store, options,
				tableSchema && { ...tableSchema, name: store });
		},
		destroy: (db, pAux, moduleName, schemaName, tableName) =>
			inner.destroy(db, pAux, moduleName, schemaName, storeOfTable(db, schemaName, tableName)),
		getCapabilities: inner.getCapabilities.bind(inner),
		getBestAccessPlan: inner.getBestAccessPlan.bind(inner),
		alterTable: async (db, schemaName, tableName, change, rows) => {
			const updated = await inner.alterTable(db, schemaName, storeOfTable(db, schemaName, tableName), change, rows);
			return { ...updated, name: tableName };
		},
	};
}
