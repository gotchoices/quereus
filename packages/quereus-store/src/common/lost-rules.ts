/**
 * Putting back the constraints that earlier versions removed from the table entries of maintained
 * tables.
 *
 * Versions before the `mv_rules_loaded` catalog entry loaded a maintained table without its CHECK,
 * UNIQUE and foreign key constraints. If they then refilled it, they saved its table entry in that
 * state. Its view entry kept the declaration until something rewrote that one too. `drop constraint`
 * has always been refused on a maintained table, so a constraint that only the view entry has was
 * lost and not dropped.
 */

import { Parser, astToString, collectColumnRefNames } from '@quereus/quereus';
import { classifyCatalogKey, parseMaterializedViewCatalogKey, parseTableCatalogKey } from './key-builder.js';
import type { CatalogEntry } from './store-module-catalog.js';
import type { RehydrationError } from './store-module-schema-sync.js';

type Statement = ReturnType<Parser['parseAll']>[number];
type CreateTable = Extract<Statement, { type: 'createTable' }>;
type AlterTable = Extract<Statement, { type: 'alterTable' }>;
type Constraint = CreateTable['constraints'][number];

/** The lowercased names of a table's columns, or `undefined` if there is no such table. */
type ColumnsOf = (schemaName: string, tableName: string) => ReadonlySet<string> | undefined;

export interface RestoredRules {
	/** The entries given, with the new text of those in {@link changed}. */
	entries: CatalogEntry[];
	/** The table entries that got constraints back. */
	changed: CatalogEntry[];
	/** One error for each constraint that no longer fits, with the statement that declares it as `ddl`. */
	unrestored: RehydrationError[];
}

/**
 * Give each table entry the constraints that only its view entry still declares.
 *
 * @param loadedColumns the columns of a table the database already holds, one of another module for
 *   instance, which a foreign key may then reference although the catalog does not have it
 */
export function restoreLostRules(entries: readonly CatalogEntry[], loadedColumns: ColumnsOf): RestoredRules {
	const viewDdl = new Map<string, string>();
	const tableDdl = new Map<string, string>();
	for (const { key, ddl } of entries) {
		const kind = classifyCatalogKey(key);
		if (kind === 'table') tableDdl.set(parseTableCatalogKey(key), ddl);
		if (kind === 'materializedView') viewDdl.set(parseMaterializedViewCatalogKey(key), ddl);
	}
	const columnsOf: ColumnsOf = (schemaName, tableName) => {
		const name = `${schemaName}.${tableName}`.toLowerCase();
		const ddl = tableDdl.get(name) ?? viewDdl.get(name);
		if (ddl === undefined) return loadedColumns(schemaName, tableName);
		const [table] = parseEntry(name, ddl);
		return table?.type === 'createTable' ? columnNames(table) : undefined;
	};

	const restored: RestoredRules = { entries: [], changed: [], unrestored: [] };
	for (const entry of entries) {
		const name = classifyCatalogKey(entry.key) === 'table' ? parseTableCatalogKey(entry.key) : undefined;
		const declaration = name === undefined ? undefined : viewDdl.get(name);
		const ddl = name === undefined || declaration === undefined
			? undefined
			: restoreInto(name, entry.ddl, declaration, columnsOf, restored.unrestored);
		const current = ddl === undefined ? entry : { key: entry.key, ddl };
		restored.entries.push(current);
		if (current !== entry) restored.changed.push(current);
	}
	return restored;
}

/** The new text of the table entry of `name`, or `undefined` if nothing is put back. */
function restoreInto(
	name: string, tableDdl: string, declaration: string, columnsOf: ColumnsOf, unrestored: RehydrationError[],
): string | undefined {
	const [table, ...indexes] = parseEntry(name, tableDdl);
	const [view] = parseEntry(name, declaration);
	if (table?.type !== 'createTable' || view?.type !== 'createTable') return undefined;

	const present = columnNames(table);
	const gone = new Set([...columnNames(view)].filter(column => !present.has(column)));
	const fitting = lostConstraints(table, indexes, view).filter(constraint => {
		const misfit = describeMisfit(name, constraint, gone, columnsOf);
		if (misfit !== undefined) {
			const declare: AlterTable = { type: 'alterTable', table: table.table, action: { type: 'addConstraint', constraint } };
			unrestored.push({
				ddl: astToString(declare),
				error: new Error(`an earlier version removed ${constraint.name === undefined ? 'an unnamed constraint' : `constraint '${constraint.name}'`} from maintained table '${name}', and it cannot be put back: ${misfit}`),
			});
		}
		return misfit === undefined;
	});
	if (fitting.length === 0) return undefined;
	const statements: Statement[] = [{ ...table, constraints: [...table.constraints, ...fitting] }, ...indexes];
	return statements.map(stmt => astToString(stmt)).join('\n');
}

function columnNames(table: CreateTable): Set<string> {
	return new Set(table.columns.map(column => column.name.toLowerCase()));
}

/** The statements of an entry, or none if it does not parse. */
function parseEntry(name: string, ddl: string): Statement[] {
	try {
		return new Parser().parseAll(ddl);
	} catch (e) {
		// Importing the entry reports it to the host as well.
		console.warn(
			`[StoreModule] The stored definition of '${name}' did not parse, so its constraints were not compared: `
				+ (e instanceof Error ? e.message : String(e)),
		);
		return [];
	}
}

/**
 * The constraints of `view` whose names `table` does not use. Only names are compared, because an
 * earlier version changed a constraint for the rename of a parent table in the table entry alone.
 *
 * Versions before 5.6.0 saved constraints without automatic names. The loss took every constraint
 * at once, so a nameless one is lost if `table` has none of its kind that the user left unnamed.
 *
 * NOTE: a constraint that was added without a name after the loss can have the automatic name of a
 * lost one, `_check_0` for instance, which then stays lost without an error. If that is ever
 * reported, compare the text of constraints with such names.
 */
function lostConstraints(table: CreateTable, indexes: readonly Statement[], view: CreateTable): Constraint[] {
	const used = new Set<string | undefined>([
		...table.constraints.map(constraint => constraint.name?.toLowerCase()),
		...indexes.map(stmt => stmt.type === 'createIndex' ? stmt.index.name.toLowerCase() : undefined),
	]);
	const unnamedKinds = new Set(table.constraints.filter(({ name }) => name === undefined || name.startsWith('_')).map(({ type }) => type));
	return view.constraints.filter(({ type, name }) =>
		type !== 'primaryKey' && (name === undefined ? !unnamedKinds.has(type) : !used.has(name.toLowerCase())));
}

/** Why `constraint` cannot be declared on table `name` as it is now; `undefined` if it can. */
function describeMisfit(
	name: string, constraint: Constraint, gone: ReadonlySet<string>, columnsOf: ColumnsOf,
): string | undefined {
	const columns = constraint.expr ? collectColumnRefNames(constraint.expr) : (constraint.columns ?? []).map(column => column.name);
	const missing = columns.find(column => gone.has(column.toLowerCase()));
	if (missing !== undefined) return `the table no longer has column '${missing}'`;

	const { foreignKey } = constraint;
	if (!foreignKey) return undefined;
	const parentSchema = foreignKey.schema ?? name.slice(0, name.indexOf('.'));
	const parent = `${parentSchema}.${foreignKey.table}`;
	const parentColumns = columnsOf(parentSchema, foreignKey.table);
	if (!parentColumns) return `there is no table '${parent}'`;
	const missingInParent = foreignKey.columns?.find(column => !parentColumns.has(column.toLowerCase()));
	return missingInParent === undefined ? undefined : `table '${parent}' has no column '${missingInParent}'`;
}
