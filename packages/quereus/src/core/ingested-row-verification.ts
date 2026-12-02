/**
 * The ingestion seam's constraint check (docs/mv-ingestion.md § Trust boundary): rows a host wrote
 * straight into storage are never refused, but each NOT NULL, row-invariant CHECK and foreign key
 * they break is marked unverified (docs/module-capabilities.md § Constraint verification state),
 * so the optimizer stops drawing conclusions the stored rows no longer support. Nothing here marks
 * a constraint verified, and nothing here throws for a row: a constraint that cannot be judged is
 * marked, since the rows are then not known to satisfy it.
 *
 * Every row of the batch is in storage when this runs, so a parent reported later in the batch
 * than its child is found, and the parent-side probe sees the children as they now stand.
 *
 * The same check also runs over whole tables ({@link markConstraintsBrokenByStoredRows}): a
 * snapshot bootstrap writes whole tables without passing through the seam, and checks them once
 * every table has landed (docs/mv-ingestion.md § DML replay vs. the ingestion seam).
 */

import type { Database } from './database.js';
import { QuereusError } from '../common/errors.js';
import { StatusCode, type Row } from '../common/types.js';
import { connectVTable } from '../runtime/utils.js';
import { makeFullScanFilterInfo } from '../vtab/filter-info.js';
import { createLogger } from '../common/logger.js';
import type { ForeignKeyConstraintSchema, RowConstraintSchema, TableSchema } from '../schema/table.js';
import type { ReferencingForeignKey } from '../schema/manager.js';
import { isMaintainedTable } from '../schema/derivation.js';
import { foreignKeyMarkPending } from '../schema/constraint-verification.js';
import { rowsViolateCheck } from '../schema/constraint-builder.js';
import { containsSubquery, isRowInvariantCheck } from '../planner/analysis/check-extraction.js';
import { columnSchemaToScalarType } from '../planner/type-utils.js';
import type { PlanningContext } from '../planner/planning-context.js';
import type { BackingRowChange } from '../vtab/backing-host.js';
import type { RestorableRows } from '../vtab/rollback-states.js';
import { childStillReferencesOldKey, foreignKeyActionPropagates } from '../runtime/foreign-key-actions.js';
import { isTruthy, sqlValueIdentical } from '../util/comparison.js';
import {
	compileConstraintEvaluator,
	constraintBuildContext,
	foreignKeyExistenceChecks,
	insertShapedFlatRow,
	insertShapedRowAttributes,
	openRowImageContext,
	type RowImageAttributes,
	type RowImageContext,
} from './row-image-constraints.js';

const log = createLogger('core:ingested-row-verification');
const warnLog = log.extend('warn');

/** One reported change, resolved to the table it names. */
export interface ResolvedRowChange {
	readonly tableSchema: TableSchema;
	readonly change: BackingRowChange;
}

/** A parent-side change to judge: a delete (`newRow` undefined) or an update. */
export interface ParentRowChange {
	readonly oldRow: Row;
	readonly newRow?: Row;
}

/** What the check judges for one table. */
export interface IngestedTableRows {
	readonly table: TableSchema;
	/** The rows now stored that nothing has judged — each insert and update image — or undefined when there are none. */
	readonly images?: RestorableRows;
	/** The old row of each image that is an update's new row, keyed by the image itself: a child key the update left as it was is not judged again. */
	readonly priorImages: ReadonlyMap<Row, Row>;
	/** Each delete, and each update, of a row of this table: what can leave a child row without its parent. */
	readonly parentChanges: readonly ParentRowChange[];
}

/**
 * The batch grouped by table, in first-reported order. A maintained table reported directly is
 * left out: that is out of contract, and its contents are derived.
 */
export function ingestedRowsByTable(changes: readonly ResolvedRowChange[]): IngestedTableRows[] {
	const byTable = new Map<TableSchema, { images: Row[]; priorImages: Map<Row, Row>; parentChanges: ParentRowChange[] }>();
	for (const { tableSchema, change } of changes) {
		if (isMaintainedTable(tableSchema)) continue;
		let entry = byTable.get(tableSchema);
		if (!entry) {
			entry = { images: [], priorImages: new Map(), parentChanges: [] };
			byTable.set(tableSchema, entry);
		}
		switch (change.op) {
			case 'insert':
				entry.images.push(change.newRow);
				break;
			case 'update':
				entry.images.push(change.newRow);
				entry.priorImages.set(change.newRow, change.oldRow);
				entry.parentChanges.push({ oldRow: change.oldRow, newRow: change.newRow });
				break;
			case 'delete':
				entry.parentChanges.push({ oldRow: change.oldRow });
				break;
		}
	}
	return [...byTable].map(([table, { images, priorImages, parentChanges }]) => ({
		table,
		images: images.length > 0 ? () => images : undefined,
		priorImages,
		parentChanges,
	}));
}

/**
 * Marks unverified each constraint the given rows break, table by table. `fkActionsRepairChildren`
 * says the batch will run the parent-side CASCADE, SET NULL and SET DEFAULT actions (the
 * `applyForeignKeyActions` facet with `foreign_keys` on): a key whose action propagates is then
 * repaired or rejected by the cascade, a statement of its own, and is not probed here.
 *
 * Each step reads the table's live record, since an earlier mark replaces it, and skips what is
 * already unverified, so a constraint costs nothing here once a batch has broken it.
 *
 * NOTE: on a replica whose constraints hold, a batch costs one pass over the images per step, one
 * prepared scan per CHECK per table, one compiled foreign-key check per table and key plus one
 * evaluation per changed image, and one child probe per inbound key per parent delete or re-key.
 * Not measured; if large sync batches show this in profiles, deduplicate key tuples per batch and
 * cache the compiled foreign-key checks by table record.
 */
export async function markConstraintsBrokenByIngestedRows(
	db: Database,
	tables: readonly IngestedTableRows[],
	fkActionsRepairChildren: boolean,
): Promise<void> {
	for (const rows of tables) {
		if (rows.images) {
			// NOT NULL first: the CHECK scan types each column from the live record, and a
			// NOT NULL still verified there would let `check (v is not null or …)` fold true
			// over an image that holds NULL.
			await markNotNullBroken(db, rows.table, rows.images);
			await markChecksBroken(db, rows.table, rows.images);
			await markOwnForeignKeysBroken(db, rows.table, rows.images, rows.priorImages);
		}
		if (rows.parentChanges.length > 0) {
			await markReferencingForeignKeysBroken(db, rows.table, rows.parentChanges, fkActionsRepairChildren);
		}
	}
}

/** A table named by the caller of the whole-table check; the schema defaults to the current one. */
export interface StoredTableName {
	readonly schemaName?: string;
	readonly tableName: string;
}

const NO_PRIOR_IMAGES: ReadonlyMap<Row, Row> = new Map();

/**
 * Marks unverified each constraint the rows now stored in `tables` break: each table's NOT NULL
 * columns, CHECKs and own foreign keys over every row it holds, then, for each table not named
 * that declares a foreign key into a named one, those keys over every row of that table. There
 * is no parent-side pass: nothing was deleted, and a child of a named table is judged whole.
 *
 * An unknown table is skipped with a log line, and a maintained one is skipped: its rows are
 * derived, and its refresh checks them. The caller holds the exec mutex and an open transaction.
 */
export async function markConstraintsBrokenByStoredRows(db: Database, tables: readonly StoredTableName[]): Promise<void> {
	const named = resolveStoredTables(db, tables);
	await markConstraintsBrokenByIngestedRows(
		db,
		[...named.values()].map(table => ({ table, images: storedRows(db, table), priorImages: NO_PRIOR_IMAGES, parentChanges: [] })),
		false,
	);
	for (const { child, parentKeys } of childrenOutside(db, named)) {
		const intoNamed = (fk: ForeignKeyConstraintSchema): boolean => parentKeys.has(referencedTableKey(child, fk));
		await markOwnForeignKeysBroken(db, child, storedRows(db, child), NO_PRIOR_IMAGES, intoNamed);
	}
}

/** The named tables that exist and are not maintained, by lowercased `schema.table`. */
function resolveStoredTables(db: Database, tables: readonly StoredTableName[]): Map<string, TableSchema> {
	const resolved = new Map<string, TableSchema>();
	for (const { schemaName, tableName } of tables) {
		const schema = schemaName ?? db.schemaManager.getCurrentSchemaName();
		const table = db._findTable(tableName, schema);
		if (!table) {
			log('Not checking stored rows of %s.%s: no such table', schema, tableName);
			continue;
		}
		if (isMaintainedTable(table)) continue;
		resolved.set(tableKey(table.schemaName, table.name), table);
	}
	return resolved;
}

/**
 * Each table outside `named` that declares a foreign key into one of them, with the named tables
 * its keys reference. Read from the live catalog, after the named tables' own marks.
 */
function childrenOutside(
	db: Database,
	named: ReadonlyMap<string, TableSchema>,
): Array<{ child: TableSchema; parentKeys: Set<string> }> {
	const byChild = new Map<string, { child: TableSchema; parentKeys: Set<string> }>();
	for (const [parentKey, parent] of named) {
		for (const { childTable } of db.schemaManager.getReferencingForeignKeys(parent.schemaName, parent.name)) {
			const childKey = tableKey(childTable.schemaName, childTable.name);
			if (named.has(childKey) || isMaintainedTable(childTable)) continue;
			let entry = byChild.get(childKey);
			if (!entry) {
				entry = { child: childTable, parentKeys: new Set() };
				byChild.set(childKey, entry);
			}
			entry.parentKeys.add(parentKey);
		}
	}
	return [...byChild.values()];
}

function tableKey(schemaName: string, tableName: string): string {
	return `${schemaName}.${tableName}`.toLowerCase();
}

function referencedTableKey(child: TableSchema, fk: ForeignKeyConstraintSchema): string {
	return tableKey(fk.referencedSchema ?? child.schemaName, fk.referencedTable);
}

/**
 * Every row `table` stores, read afresh from its module on each call by a full scan. Read below
 * the planner, so no declared constraint can fold a row out of the read, and no statement
 * announces a column NOT NULL over rows that may break it.
 */
function storedRows(db: Database, table: TableSchema): RestorableRows {
	return async function* () {
		const vtab = await connectVTable(db, table);
		try {
			if (typeof vtab.query !== 'function') {
				throw new QuereusError(`Table '${table.schemaName}.${table.name}' does not support query`, StatusCode.UNSUPPORTED);
			}
			yield* vtab.query(makeFullScanFilterInfo());
		} finally {
			await vtab.disconnect();
		}
	};
}

function liveRecord(db: Database, table: TableSchema): TableSchema | undefined {
	return db.schemaManager.getTable(table.schemaName, table.name);
}

/**
 * `judge`'s verdict that the rows break a constraint, or true when judging it failed (a CHECK
 * expression raising an error on some image, say): the rows are then not known to satisfy it.
 */
async function breaks(table: TableSchema, constraint: string, judge: () => Promise<boolean>): Promise<boolean> {
	try {
		return await judge();
	} catch (e) {
		warnLog('Could not judge %s of %s.%s over ingested rows; marking it unverified: %O', constraint, table.schemaName, table.name, e);
		return true;
	}
}

async function markNotNullBroken(db: Database, reported: TableSchema, images: RestorableRows): Promise<void> {
	const table = liveRecord(db, reported);
	if (!table) return;
	const pending = new Set<number>();
	table.columns.forEach((column, index) => {
		if (column.notNull && column.notNullUnverified !== true) pending.add(index);
	});
	if (pending.size === 0) return;

	const broken: Record<string, boolean> = {};
	for await (const image of images()) {
		for (const index of pending) {
			if (image[index] !== null && image[index] !== undefined) continue;
			broken[table.columns[index].name] = false;
			pending.delete(index);
		}
		if (pending.size === 0) break;
	}
	if (Object.keys(broken).length > 0) {
		db.schemaManager.setConstraintVerification(table.schemaName, table.name, { notNull: broken });
	}
}

/**
 * The CHECKs the optimizer may draw facts from: row invariants (`isRowInvariantCheck`) with no
 * subquery. A partial-mask CHECK is owed nothing by stored rows, and a subquery-bearing one, whose
 * truth also depends on the tables it reads, is never lifted. Within a judged CHECK, a conjunct
 * reading a mutation-context variable is left out, as the lift leaves it out.
 */
async function markChecksBroken(db: Database, reported: TableSchema, images: RestorableRows): Promise<void> {
	const table = liveRecord(db, reported);
	if (!table) return;
	const broken: RowConstraintSchema[] = [];
	for (const check of table.checkConstraints) {
		if (check.unverified === true || !isRowInvariantCheck(check) || containsSubquery(check.expr)) continue;
		if (await breaks(table, `CHECK ${check.name ?? '(unnamed)'}`, () => rowsViolateCheck(db, table, check, images, true))) {
			broken.push(check);
		}
	}
	if (broken.length > 0) {
		db.schemaManager._markConstraintsUnverified(table.schemaName, table.name, { checks: broken });
	}
}

/** Judges `reported`'s own foreign keys over `images`: every key, or only those `include` accepts. */
async function markOwnForeignKeysBroken(
	db: Database,
	reported: TableSchema,
	images: RestorableRows,
	priorImages: ReadonlyMap<Row, Row>,
	include?: (fk: ForeignKeyConstraintSchema) => boolean,
): Promise<void> {
	const table = liveRecord(db, reported);
	if (!table) return;
	const pending = (table.foreignKeys ?? []).filter(fk => fk.unverified !== true && (include?.(fk) ?? true));
	if (pending.length === 0) return;

	const compiler = new ExistenceCheckCompiler(db, table);
	const broken: ForeignKeyConstraintSchema[] = [];
	for (const fk of pending) {
		if (await breaks(table, `FOREIGN KEY ${fk.name ?? '(unnamed)'}`, () => imagesOrphanKey(compiler, fk, images, priorImages))) {
			broken.push(fk);
		}
	}
	if (broken.length > 0) {
		db.schemaManager._markConstraintsUnverified(table.schemaName, table.name, { foreignKeys: broken });
	}
}

/** Whether some image holds a key of `fk` that no parent row has; stops at the first. */
async function imagesOrphanKey(
	compiler: ExistenceCheckCompiler,
	fk: ForeignKeyConstraintSchema,
	images: RestorableRows,
	priorImages: ReadonlyMap<Row, Row>,
): Promise<boolean> {
	let check: CompiledExistenceCheck | undefined;
	try {
		for await (const image of images()) {
			if (!childKeyToJudge(fk, image, priorImages.get(image))) continue;
			check ??= compiler.compile(fk);
			if (!await check.parentFound(image)) return true;
		}
		return false;
	} finally {
		check?.close();
	}
}

/**
 * Whether `image` can break `fk`: every key column holds a value (MATCH SIMPLE: a NULL in any of
 * them satisfies the key), and for an update's image (`prior` given) some key value changed,
 * compared binary. An unchanged key was judged, or marked, when it was written.
 */
function childKeyToJudge(fk: ForeignKeyConstraintSchema, image: Row, prior: Row | undefined): boolean {
	if (fk.columns.some(index => image[index] === null || image[index] === undefined)) return false;
	return prior === undefined || fk.columns.some(index => !sqlValueIdentical(image[index], prior[index]));
}

/** One key's child-side existence test, compiled, over a row slot of its own. */
interface CompiledExistenceCheck {
	parentFound(image: Row): Promise<boolean>;
	close(): void;
}

/**
 * Compiles the child-side existence test of a table's foreign keys through the builder DML uses
 * (`buildChildSideFKChecks`), so collation and type pairing match enforcement. The parent is read
 * from storage, never from the images, which is what a self-referencing key needs. The build
 * context and the attribute pair are made on first use and shared by the table's keys.
 */
class ExistenceCheckCompiler {
	private shape: { readonly ctx: PlanningContext; readonly attributes: RowImageAttributes } | undefined;

	constructor(private readonly db: Database, private readonly table: TableSchema) {}

	compile(fk: ForeignKeyConstraintSchema): CompiledExistenceCheck {
		const { ctx, attributes } = this.shape ??= {
			ctx: constraintBuildContext(this.db, this.table.schemaName),
			// The images were never checked, so NEW trusts no declared NOT NULL.
			attributes: insertShapedRowAttributes(this.table, column => columnSchemaToScalarType(column, { nullable: true })),
		};
		const evaluators = foreignKeyExistenceChecks(ctx, this.table, fk, attributes)
			.map(plan => compileConstraintEvaluator(this.db, plan));
		const context: RowImageContext = openRowImageContext(this.db, attributes.flatRowDescriptor);
		return {
			parentFound: async image => {
				context.set(insertShapedFlatRow(image));
				for (const evaluate of evaluators) {
					const value = await evaluate(context.rctx);
					// The constraint-check rule: NULL passes, anything else fails unless truthy.
					if (value !== null && !isTruthy(value)) return false;
				}
				return true;
			},
			close: () => context.close(),
		};
	}
}

async function markReferencingForeignKeysBroken(
	db: Database,
	reported: TableSchema,
	parentChanges: readonly ParentRowChange[],
	fkActionsRepairChildren: boolean,
): Promise<void> {
	const parent = liveRecord(db, reported);
	if (!parent) return;
	const sm = db.schemaManager;
	const broken: ReferencingForeignKey[] = [];
	for (const { childTable, fk } of sm.getReferencingForeignKeys(parent.schemaName, parent.name)) {
		const child = sm.getTable(childTable.schemaName, childTable.name);
		if (!child || !foreignKeyMarkPending(child, fk)) continue;
		const judge = (): Promise<boolean> => parentChangesOrphanChildren(db, parent, child, fk, parentChanges, fkActionsRepairChildren);
		if (await breaks(child, `FOREIGN KEY ${fk.name ?? '(unnamed)'}`, judge)) broken.push({ childTable: child, fk });
	}
	sm._markForeignKeysUnverified(broken);
}

/** Whether some delete or re-key in `parentChanges` leaves a row of `child` holding the old key of `fk`; stops at the first. */
async function parentChangesOrphanChildren(
	db: Database,
	parent: TableSchema,
	child: TableSchema,
	fk: ForeignKeyConstraintSchema,
	parentChanges: readonly ParentRowChange[],
	fkActionsRepairChildren: boolean,
): Promise<boolean> {
	for (const { oldRow, newRow } of parentChanges) {
		if (fkActionsRepairChildren && foreignKeyActionPropagates(fk, newRow === undefined ? 'delete' : 'update')) continue;
		// NOTE: the probe asks whether a child holds the old key, not whether some parent still
		// does, so it marks a key another parent row satisfies: a delete and re-insert of the same
		// key in one batch, or (as RESTRICT does) a second parent row equal to the old key under
		// the key's collation. Errs toward marking, and the sync adapter collapses the first to
		// one update; if another reporter sends it often, skip an old key some image of the batch
		// holds again.
		if (await childStillReferencesOldKey(db, parent, child, fk, oldRow, newRow)) return true;
	}
	return false;
}
