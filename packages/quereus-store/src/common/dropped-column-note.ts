/**
 * The note that a column is being dropped, for providers whose stores cannot be written together.
 *
 * There, `drop column` writes the rows, the narrowed indexes and the table's catalog entry one after
 * another, and a stored row does not say which layout it has. So the statement first stores a note of
 * what it is about to do, and the next session finishes from it whatever a stop or a failed write left
 * undone (`StoreModuleSchemaSync.recoverDroppedColumns`). See `docs/store-catalog-persistence.md`
 * § Dropping a column.
 *
 * These functions only read and write the stores they are given. Which tables have an unfinished drop is
 * module state, kept in `StoreModuleBase`.
 */

import type { KVStore } from './kv-store.js';
import {
	buildCatalogKey,
	buildDroppedColumnNoteKey,
	buildDroppedColumnNoteScanBounds,
	buildFullScanBounds,
	parseDroppedColumnNoteKey,
} from './key-builder.js';
import { deserializeRow, serializeRow } from './serialization.js';

/** The value of a note, stored as JSON. */
export interface DroppedColumnNote {
	/**
	 * What may still be undone: `rows` means the rows, and with them everything after; `indexes` means
	 * the narrowed indexes only. The distinction is needed because an `add column` after the recovery
	 * makes the rows as long as `columns` again, and they must not be cut a second time.
	 */
	phase: 'rows' | 'indexes';
	schemaName: string;
	tableName: string;
	/** Position of the dropped column. */
	slot: number;
	/** Number of columns before the drop. */
	columns: number;
	/** The table's catalog entry after the drop. */
	ddl: string;
	/** Names of the indexes that lose the column and keep others. */
	indexes: readonly string[];
}

/** A note as found in the catalog, not decoded yet. */
export interface StoredDroppedColumnNote {
	/** Qualified lowercased `schema.table`, from the key. */
	table: string;
	value: Uint8Array;
}

function encodeNote(note: DroppedColumnNote): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(note));
}

function isNote(value: unknown): value is DroppedColumnNote {
	if (typeof value !== 'object' || value === null) return false;
	const note = value as Partial<Record<keyof DroppedColumnNote, unknown>>;
	return (note.phase === 'rows' || note.phase === 'indexes')
		&& typeof note.schemaName === 'string'
		&& typeof note.tableName === 'string'
		&& Number.isInteger(note.slot)
		&& Number.isInteger(note.columns)
		&& typeof note.ddl === 'string'
		&& Array.isArray(note.indexes) && note.indexes.every(name => typeof name === 'string');
}

/** Throws if `value` is not a note. */
export function decodeDroppedColumnNote(value: Uint8Array): DroppedColumnNote {
	const note: unknown = JSON.parse(new TextDecoder().decode(value));
	if (!isNote(note)) throw new Error('The note of the dropped column is not readable');
	return note;
}

export async function loadDroppedColumnNotes(catalog: KVStore): Promise<StoredDroppedColumnNote[]> {
	const notes: StoredDroppedColumnNote[] = [];
	for await (const { key, value } of catalog.iterate(buildDroppedColumnNoteScanBounds())) {
		notes.push({ table: parseDroppedColumnNoteKey(key), value });
	}
	return notes;
}

/**
 * Store `note`. To be awaited before the first row is written.
 *
 * NOTE: a write batch cannot be synced, so the order of the writes after this one is only certain when
 * the process stops, not when the power fails: a provider that keeps each store in a file of its own
 * could then lose the rows and keep the catalog entry. If `WriteBatch.write` gains a `sync` option, use
 * it for the row batches here and in `StoreTable.migrateRows`.
 */
export async function writeDroppedColumnNote(catalog: KVStore, note: DroppedColumnNote): Promise<void> {
	await catalog.put(buildDroppedColumnNoteKey(note.schemaName, note.tableName), encodeNote(note), { sync: true });
}

/** Delete the note of a table, if it has one. */
export async function deleteDroppedColumnNote(catalog: KVStore, { schemaName, tableName }: DroppedColumnNote): Promise<void> {
	const key = buildDroppedColumnNoteKey(schemaName, tableName);
	// Read first, so that a note which was never stored needs no write, which could fail as well.
	if (await catalog.get(key) !== undefined) await catalog.delete(key, { sync: true });
}

/**
 * Undo the drop, for the stored table of a materialized view. The view's own definition, which is
 * another catalog entry, still has the column, so a table without it could not hold the view. The caller
 * has the view recomputed, which restores the rows removed here: those already without the column.
 */
export async function undoDroppedColumn(data: KVStore, catalog: KVStore, note: DroppedColumnNote): Promise<void> {
	const rows = data.batch();
	for await (const { key, value } of data.iterate(buildFullScanBounds())) {
		if (deserializeRow(value).length < note.columns) rows.delete(key);
	}
	await rows.write();
	await deleteDroppedColumnNote(catalog, note);
}

/** The statement's last write: the table's new catalog entry in, the note out. */
export async function completeDroppedColumn(catalog: KVStore, note: DroppedColumnNote, entry: Uint8Array): Promise<void> {
	const batch = catalog.batch();
	batch.put(buildCatalogKey(note.schemaName, note.tableName), entry);
	batch.delete(buildDroppedColumnNoteKey(note.schemaName, note.tableName));
	await batch.write();
}

/**
 * Bring the rows and the catalog entry of a note in phase `rows` to the new layout, and move the note
 * to phase `indexes`. Can be cut short and repeated: the rows are one batch, so they are all in the old
 * layout or all in the new one, and only the old one has `columns` values or more. A row can have more
 * when an `add column` was interrupted before the drop; the drop discards those values.
 */
export async function finishDroppedColumnRows(data: KVStore, catalog: KVStore, note: DroppedColumnNote): Promise<void> {
	const rows = data.batch();
	for await (const { key, value } of data.iterate(buildFullScanBounds())) {
		const row = deserializeRow(value);
		if (row.length < note.columns) continue;
		rows.put(key, serializeRow(row.filter((_, i) => i !== note.slot && i < note.columns)));
	}
	await rows.write();

	const entries = catalog.batch();
	entries.put(buildCatalogKey(note.schemaName, note.tableName), new TextEncoder().encode(note.ddl));
	entries.put(buildDroppedColumnNoteKey(note.schemaName, note.tableName), encodeNote({ ...note, phase: 'indexes' }));
	await entries.write();
}
