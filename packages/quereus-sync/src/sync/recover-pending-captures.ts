/**
 * Recording what an earlier run committed and never recorded, from the notes it left
 * (`metadata/pending-capture.ts`).
 *
 * A note says which rows to look at, not what happened to them: its transaction may have
 * landed, failed, or landed in part, and later transactions may have been recorded since.
 * So each row is compared with its records as both stand now, and only a difference is
 * recorded. It takes a fresh clock tick, because nothing here knows when it was written.
 *
 * Runs in two steps, each recording and shrinking the notes in one batch, so a process
 * that stops in between continues where it was: the schema events of all notes first, and
 * then each note's rows, under the names and generations the first step left.
 */

import {
	foldDefaultToType,
	isHiddenImplicitIndex,
	sqlValueIdentical,
	type ColumnSchema,
	type Database,
	type DatabaseDataChangeEvent,
	type DatabaseSchemaChangeEvent,
	type Row,
	type SqlValue,
	type TableSchema,
	type TransactionCommitBatch,
} from '@quereus/quereus';
import type { WriteBatch } from '@quereus/store';
import type { ColumnVersion } from '../metadata/column-version.js';
import { encodePkIdentity, joinKeyParts } from '../metadata/keys.js';
import type { NotedTable, PendingCapture, PendingCaptureNote, PendingCaptureStore } from '../metadata/pending-capture.js';
import { alterPrimaryKeyColumns } from './migration-ddl.js';
import { listSnapshotCheckpoints } from './snapshot-checkpoint.js';
import { alterationWasUndone } from './store-adapter.js';
import type { SyncContext } from './sync-context.js';
import { catalogKey, nameAfter } from './table-names.js';
import { externalWriterOf, migrationStreamState, receiversCanWrite } from './unrecorded-rows.js';

/**
 * Local commit capture for one synthetic transaction. `settleNotes` stages what becomes of
 * the notes into the batch that records it.
 */
export type RecordRecovered = (
	batch: TransactionCommitBatch,
	settleNotes: (kvBatch: WriteBatch) => void,
) => Promise<void>;

/**
 * Record what `notes` lead to. Runs on the commit chain, ahead of every new commit. Never
 * throws: what fails is logged and keeps its note for the next open.
 */
export async function recoverPendingCaptures(
	ctx: SyncContext,
	db: Database,
	store: PendingCaptureStore,
	notes: readonly PendingCaptureNote[],
	record: RecordRecovered,
): Promise<void> {
	if (notes.length === 0) return;
	try {
		if (db._isExplicitTransaction()) {
			// Reading a row waits for that transaction, whose owner may be waiting for this.
			console.warn('[Sync] Changes an earlier run did not record wait for the next start: a transaction is open');
			return;
		}
		if ((await listSnapshotCheckpoints(ctx)).length > 0) {
			console.warn('[Sync] Changes an earlier run did not record wait for the next start: a snapshot is partly applied, and its cleared metadata makes every row look changed');
			return;
		}
		const rekeyed = tablesRekeyed(db, notes);
		const placed = await recoverSchemaEvents(ctx, db, store, notes, rekeyed, record);
		for (const note of placed) await recoverRows(ctx, db, store, note, rekeyed, record);
	} catch (error) {
		await reportFailure(ctx, 'Could not record the changes an earlier run left unrecorded; they wait for the next start', error);
	}
}

/** Log a failed step and re-read the identity index, which its abandoned batch may have moved ahead of disk. */
async function reportFailure(ctx: SyncContext, message: string, error: unknown): Promise<void> {
	console.error(`[Sync] ${message}:`, error);
	await ctx.tableIdentity.load();
}

// ============================================================================
// Schema events
// ============================================================================

/** A noted schema event and the note it is from. */
interface NotedEvent {
	readonly sequence: number;
	readonly event: DatabaseSchemaChangeEvent;
}

function notedEvents(notes: readonly PendingCaptureNote[]): NotedEvent[] {
	return notes.flatMap(({ sequence, capture }) => capture.schemaEvents.map(event => ({ sequence, event })));
}

/**
 * The tables, by {@link catalogKey} of their current name, whose primary key a noted
 * transaction changed. Their records are still filed under the old key, and re-filing them
 * needs the rows as they were then, so recovery leaves such a table alone and says so.
 */
function tablesRekeyed(db: Database, notes: readonly PendingCaptureNote[]): ReadonlySet<string> {
	const events = notedEvents(notes).map(noted => noted.event);
	const rekeyed = new Set<string>();
	events.forEach((event, i) => {
		if (event.oldKeyColumns === undefined && alterPrimaryKeyColumns(event.ddl) === undefined) return;
		const name = nameAfter(events.slice(i + 1), event.schemaName, event.objectName);
		if (name === undefined || !db.schemaManager.getTable(event.schemaName, name)) return;
		rekeyed.add(catalogKey(event.schemaName, name));
		console.error(
			`[Sync] ${event.schemaName}.${name}: its primary key changed in a transaction an earlier run did not record. `
				+ `That change and the ones noted with it cannot be recovered and will not reach other devices`,
		);
	});
	return rekeyed;
}

/**
 * Record the noted schema events that took effect. Returns the notes with only rows left
 * in them, each table under its current name.
 */
async function recoverSchemaEvents(
	ctx: SyncContext,
	db: Database,
	store: PendingCaptureStore,
	notes: readonly PendingCaptureNote[],
	rekeyed: ReadonlySet<string>,
	record: RecordRecovered,
): Promise<PendingCaptureNote[]> {
	const events = await eventsToRecord(ctx, db, notes, rekeyed);
	const captures = notes.map((note, i) => rowsLeft(db, note, notedEvents(notes.slice(i + 1)), rekeyed));
	if (events.length === 0) return notes.map((note, i) => ({ ...note, capture: captures[i] }));

	let settled: PendingCaptureNote[] = [];
	await record({ schemaEvents: events, dataEvents: [] }, kvBatch => {
		settled = notes.map((note, i) => store.settleBatch(kvBatch, note, captures[i]));
	});
	return settled;
}

/** A note's rows with the renames of the later notes applied, less those of tables that are gone or {@link tablesRekeyed}. */
function rowsLeft(
	db: Database,
	note: PendingCaptureNote,
	later: readonly NotedEvent[],
	rekeyed: ReadonlySet<string>,
): PendingCapture {
	const laterEvents = later.map(noted => noted.event);
	const exists = (schema: string, table: string): boolean => db.schemaManager.getTable(schema, table) !== undefined;
	const tables = note.capture.tables.flatMap((noted): NotedTable[] => {
		const name = nameAfter(laterEvents, noted.schema, noted.table);
		// Dropped later. A table that has the name again is compared all the same: with
		// captures queued, a row's own note can only guess which of the two it belongs to.
		if (name === undefined && !exists(noted.schema, noted.table)) return [];
		const table = name !== undefined && exists(noted.schema, name) ? name : noted.table;
		return rekeyed.has(catalogKey(noted.schema, table)) ? [] : [{ ...noted, table }];
	});
	return { schemaEvents: [], tables };
}

/**
 * The noted schema events to record: those whose effect the catalog shows, or that a later
 * noted event built on. A create and the drop that ended it cancel out.
 */
async function eventsToRecord(
	ctx: SyncContext,
	db: Database,
	notes: readonly PendingCaptureNote[],
	rekeyed: ReadonlySet<string>,
): Promise<DatabaseSchemaChangeEvent[]> {
	const noted = notedEvents(notes);
	const events = noted.map(({ event }) => event);
	const undone = undoneAlterations(db, noted);
	const review = new SchemaEventReview(ctx, db);
	const recorded: DatabaseSchemaChangeEvent[] = [];
	for (const [i, event] of events.entries()) {
		const later = events.slice(i + 1);
		const name = event.objectType === 'index' ? undefined : nameAfter(later, event.schemaName, event.objectName);
		if (name !== undefined && rekeyed.has(catalogKey(event.schemaName, name))) continue;
		if (undone.has(event)) continue;
		if (await review.tookEffect(event, later, name)) recorded.push(event);
	}
	return recorded;
}

/** Decides noted schema events one by one, in order, remembering what the earlier ones came to. */
class SchemaEventReview {
	/** Objects whose noted create is not recorded, because a later event ended them. */
	private readonly unsent = new Set<string>();
	/** Table names a recorded drop or rename has freed. */
	private readonly vacated = new Set<string>();

	constructor(private readonly ctx: SyncContext, private readonly db: Database) {}

	/** `current` is the table's name after `later`; `undefined` when they dropped it, and for an index. */
	async tookEffect(event: DatabaseSchemaChangeEvent, later: readonly DatabaseSchemaChangeEvent[], current: string | undefined): Promise<boolean> {
		if (event.objectType === 'index') return this.indexEventTookEffect(event, later);
		if (event.objectType === 'table' && event.type === 'create') return this.createTookEffect(event, current);
		if (event.objectType === 'table' && event.type === 'drop') return this.dropTookEffect(event, later);
		if (event.oldObjectName !== undefined) return this.renameTookEffect(event, event.oldObjectName, later, current);
		// An alteration. Where the table is gone, the drop says all there is to say.
		return current !== undefined && this.tableExists(event.schemaName, current);
	}

	private async createTookEffect(event: DatabaseSchemaChangeEvent, current: string | undefined): Promise<boolean> {
		const { schemaName, objectName } = event;
		if (current === undefined || !this.tableExists(schemaName, current)) {
			this.unsent.add(joinKeyParts('table', schemaName, objectName));
			return false;
		}
		// A write to the table since may have announced it already. The generation tells it
		// from an earlier table of this name, whose migrations also read as live once it has
		// been renamed away.
		return this.vacated.has(joinKeyParts(schemaName, objectName))
			|| this.ctx.tableIdentity.generationOf(schemaName, objectName) === undefined
			|| await migrationStreamState(this.ctx, schemaName, 'table', objectName) !== 'live';
	}

	private async dropTookEffect(event: DatabaseSchemaChangeEvent, later: readonly DatabaseSchemaChangeEvent[]): Promise<boolean> {
		const { schemaName, objectName } = event;
		if (this.unsent.delete(joinKeyParts('table', schemaName, objectName))) return false;
		if (this.tableExists(schemaName, objectName) && !takesTableName(later, schemaName, objectName)) return false;
		if (await migrationStreamState(this.ctx, schemaName, 'table', objectName) === 'dropped') return false;
		this.vacated.add(joinKeyParts(schemaName, objectName));
		return true;
	}

	private renameTookEffect(
		event: DatabaseSchemaChangeEvent,
		oldName: string,
		later: readonly DatabaseSchemaChangeEvent[],
		current: string | undefined,
	): boolean {
		const { schemaName, objectName } = event;
		if (this.unsent.delete(joinKeyParts('table', schemaName, oldName))) {
			this.unsent.add(joinKeyParts('table', schemaName, objectName));
			return false;
		}
		if (current !== undefined && !this.tableExists(schemaName, current)) return false;
		if (this.tableExists(schemaName, oldName) && !takesTableName(later, schemaName, oldName)) return false;

		const identity = this.ctx.tableIdentity;
		if (identity.generationOf(schemaName, oldName) !== undefined
			&& identity.generationOf(schemaName, objectName) !== undefined
			&& !this.vacated.has(joinKeyParts(schemaName, objectName))) {
			console.error(
				`[Sync] ${schemaName}.${oldName} was renamed to ${objectName} in a transaction that failed or was never recorded, and changes `
					+ `have been recorded under the new name since. The rename cannot be recovered and will not reach other devices`,
			);
			return false;
		}
		this.vacated.add(joinKeyParts(schemaName, oldName));
		return true;
	}

	private indexEventTookEffect(event: DatabaseSchemaChangeEvent, later: readonly DatabaseSchemaChangeEvent[]): boolean {
		const { schemaName, objectName } = event;
		const key = joinKeyParts('index', schemaName, objectName);
		const exists = indexExists(this.db, schemaName, objectName);
		const createdLater = later.some(e =>
			e.objectType === 'index' && e.type === 'create' && e.schemaName === schemaName && e.objectName === objectName);
		if (event.type === 'create') {
			if (exists && !createdLater) return true;
			this.unsent.add(key);
			return false;
		}
		if (this.unsent.delete(key)) return false;
		return !exists || createdLater;
	}

	private tableExists(schema: string, table: string): boolean {
		return this.db.schemaManager.getTable(schema, table) !== undefined;
	}
}

/** Whether one of `events` gives a table this name. */
function takesTableName(events: readonly DatabaseSchemaChangeEvent[], schema: string, table: string): boolean {
	return events.some(e => e.objectType === 'table' && e.schemaName === schema && e.objectName === table
		&& (e.type === 'create' || e.oldObjectName !== undefined));
}

function indexExists(db: Database, schemaName: string, indexName: string): boolean {
	const wanted = indexName.toLowerCase();
	for (const schema of db.schemaManager._getAllSchemas()) {
		if (schema.name.toLowerCase() !== schemaName.toLowerCase()) continue;
		for (const table of schema.getAllTables()) {
			if (table.indexes?.some(index => index.name.toLowerCase() === wanted && !isHiddenImplicitIndex(table, index.name))) return true;
		}
	}
	return false;
}

/**
 * The noted alterations a failed commit took back, which only a module that rolls DDL back
 * can do. The catalog can answer only for a table's last noted alteration, since a later
 * one may have replaced what an earlier one did, and that answer goes for the alterations
 * of the same transaction.
 */
function undoneAlterations(db: Database, noted: readonly NotedEvent[]): ReadonlySet<DatabaseSchemaChangeEvent> {
	const undone = new Set<DatabaseSchemaChangeEvent>();
	const events = noted.map(({ event }) => event);
	const lastOf = new Map<string, { sequence: number; undone: boolean }>();
	for (let i = noted.length - 1; i >= 0; i--) {
		const { sequence, event } = noted[i];
		const { objectType, type, schemaName, objectName, ddl } = event;
		const alters = objectType === 'column' || (objectType === 'table' && type === 'alter' && event.oldObjectName === undefined);
		const name = alters ? nameAfter(events.slice(i + 1), schemaName, objectName) : undefined;
		if (name === undefined) continue;
		const key = catalogKey(schemaName, name);
		let last = lastOf.get(key);
		if (!last) {
			last = { sequence, undone: alterationWasUndone(db, { type: 'alter_column', schema: schemaName, table: name, ddl: ddl ?? '' }) };
			lastOf.set(key, last);
		}
		if (last.undone && last.sequence === sequence) undone.add(event);
	}
	return undone;
}

// ============================================================================
// Rows
// ============================================================================

/** Record what one note's rows need, and end the note, less the rows whose table cannot be found. */
async function recoverRows(
	ctx: SyncContext,
	db: Database,
	store: PendingCaptureStore,
	note: PendingCaptureNote,
	rekeyed: ReadonlySet<string>,
	record: RecordRecovered,
): Promise<void> {
	try {
		const dataEvents: DatabaseDataChangeEvent[] = [];
		const kept: NotedTable[] = [];
		for (const noted of note.capture.tables) {
			const tables = tablesOf(ctx, db, noted, rekeyed);
			if (!tables) {
				console.warn(`[Sync] Unrecorded changes to ${noted.schema}.${noted.table} wait for a later start: the catalog does not have the table, and nothing says it was dropped`);
				kept.push(noted);
				continue;
			}
			try {
				for (const table of tables) dataEvents.push(...await changedRows(ctx, db, table, noted));
			} catch (error) {
				console.error(`[Sync] Unrecorded changes to ${noted.schema}.${noted.table} wait for the next start, because they could not be read:`, error);
				kept.push(noted);
			}
		}
		await record({ schemaEvents: [], dataEvents }, kvBatch => {
			store.settleBatch(kvBatch, note, {
				schemaEvents: [],
				tables: kept.map(table => withGeneration(ctx, table, kvBatch)),
			});
		});
	} catch (error) {
		await reportFailure(ctx, `Could not record the changes of note ${note.sequence}; they wait for the next start`, error);
	}
}

/**
 * Rows kept in a note need a generation, so that a drop of their table ends the note. One
 * that nothing had been filed for gets it here.
 */
export function withGeneration(ctx: Pick<SyncContext, 'tableIdentity'>, noted: NotedTable, kvBatch: WriteBatch): NotedTable {
	if (noted.generation !== undefined) return noted;
	return { ...noted, generation: ctx.tableIdentity.ensure(noted.schema, noted.table, kvBatch) };
}

/**
 * The tables a note's rows can be in: the one that has the generation now, and the one that
 * has the name. They are usually one table. Where they are not, both are compared, which
 * costs a read and never records anything untrue. Empty when the rows are gone for good,
 * `undefined` when the table is missing and may come back.
 */
function tablesOf(ctx: SyncContext, db: Database, noted: NotedTable, rekeyed: ReadonlySet<string>): TableSchema[] | undefined {
	const { schema, generation, keyColumns } = noted;
	const current = generation === undefined ? undefined : ctx.tableIdentity.nameOf(generation);
	const retired = generation !== undefined && current === undefined;
	const names = new Set([noted.table, ...(current ? [current.table] : [])]);
	const existing = [...names]
		.filter(name => ctx.isTableInBasis(schema, name))
		.flatMap(name => db.schemaManager.getTable(schema, name) ?? [])
		.filter(table => receiversCanWrite(table));
	if (existing.length === 0) return retired ? [] : undefined;
	if (existing.some(table => rekeyed.has(catalogKey(schema, table.name)))) return [];

	const sameKey = existing.filter(table => hasKeyColumns(table, keyColumns));
	if (sameKey.length === 0 && !retired) {
		console.error(
			`[Sync] ${schema}.${noted.table}: its primary key changed after changes an earlier run did not record. `
				+ `Those changes cannot be recovered and will not reach other devices`,
		);
	}
	return sameKey;
}

function hasKeyColumns(table: TableSchema, keyColumns: readonly string[]): boolean {
	const key = table.primaryKeyDefinition;
	return key.length === keyColumns.length
		&& key.every(({ index }, i) => table.columns[index].name.toLowerCase() === keyColumns[i].toLowerCase());
}

/** The changes to record for a note's rows in `table`: at most one per row. */
async function changedRows(ctx: SyncContext, db: Database, table: TableSchema, noted: NotedTable): Promise<DatabaseDataChangeEvent[]> {
	const keying = ctx.getPkKeying(table.schemaName, table.name);
	const rows = new Map<string, { pk: SqlValue[]; deleted: boolean }>();
	for (const pk of noted.deleted) rows.set(encodePkIdentity(pk, keying), { pk, deleted: true });
	// One row can be noted as both: under two spellings of its key, or written under the
	// table's old name and deleted under its new one. The delete counts if the row is gone.
	for (const pk of noted.written) {
		const identity = encodePkIdentity(pk, keying);
		rows.set(identity, { pk, deleted: rows.has(identity) });
	}

	const keys = [...rows.values()];
	const live = await readLiveRows(db, table, keys.map(({ pk }) => pk));
	const events: DatabaseDataChangeEvent[] = [];
	for (const [i, { pk, deleted }] of keys.entries()) {
		const event = await changeToRecord(ctx, table, pk, live[i], deleted);
		if (event) events.push(event);
	}
	return events;
}

/**
 * Read rows by key as they are committed. Through the storage module rather than SQL,
 * which would compare the key under the column's rules for `=` instead of the key's own.
 */
function readLiveRows(db: Database, table: TableSchema, keys: readonly SqlValue[][]): Promise<Array<Row | null>> {
	return db.runOutsideTransaction(async () => {
		const stored = externalWriterOf(table)?.getTableForExternalWrite(db, table.schemaName, table.name);
		if (!stored) throw new Error(`Module '${table.vtabModuleName}' has no stored table ${table.schemaName}.${table.name}`);
		const rows: Array<Row | null> = [];
		for (const pk of keys) rows.push(await stored.readRowByPk(pk));
		return rows;
	});
}

/** What to record for one row, or nothing when its records already say what is stored. */
async function changeToRecord(
	ctx: SyncContext,
	table: TableSchema,
	pk: SqlValue[],
	live: Row | null,
	deleted: boolean,
): Promise<DatabaseDataChangeEvent | undefined> {
	const { schemaName, name: tableName, vtabModuleName: moduleName } = table;
	const cells = await ctx.columnVersions.getRowVersions(schemaName, tableName, pk);
	if (!live) {
		// A delete removes the row's cells, so a row that has any was never recorded as
		// deleted. A deleted row that sync had never recorded has none, and other devices
		// may still have it.
		const unrecorded = cells.size > 0 || (deleted && !await ctx.tombstones.getTombstone(schemaName, tableName, pk));
		return unrecorded ? { type: 'delete', moduleName, schemaName, tableName, key: pk, remote: false } : undefined;
	}

	const key = table.primaryKeyDefinition.map(({ index }) => live[index]);
	if (cells.size === 0) return { type: 'insert', moduleName, schemaName, tableName, key, newRow: live, remote: false };
	const oldRow = table.columns.map(column => recordedValue(column, cells));
	if (oldRow.every((value, i) => sqlValueIdentical(value, live[i]))) return undefined;
	return { type: 'update', moduleName, schemaName, tableName, key, oldRow, newRow: live, remote: false };
}

/**
 * What the records say a cell holds. `alter table … add column` records nothing for the
 * rows it fills in, so a cell with no record holds what it filled in.
 */
function recordedValue(column: ColumnSchema, cells: ReadonlyMap<string, ColumnVersion>): SqlValue {
	const cell = cells.get(column.name);
	return cell ? cell.value : foldDefaultToType(column.defaultValue, column.logicalType, column.name) ?? null;
}
