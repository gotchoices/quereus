/**
 * Pending captures: a durable note of what a local transaction is about to commit.
 *
 * The engine commits a transaction first and local capture records it afterwards, so a
 * process that stops in between leaves rows no other device will ever hear of. The note
 * closes that gap: it is on disk before the first storage module commits, and the batch
 * that records the transaction deletes it, so at every moment a committed change is
 * either noted or recorded. The next open reads what is left and works out from the rows
 * themselves what to record (`sync/recover-pending-captures.ts`).
 *
 * A note therefore names keys, not values, and may name rows that never changed.
 *
 * Stored as `pc:{sequence}:{part}`, JSON. Sequence numbers only rise: a failed commit
 * keeps its note, and the next one must not write over it.
 */

import type { DatabaseSchemaChangeEvent, SqlValue } from '@quereus/quereus';
import type { KVStore, WriteBatch } from '@quereus/store';
import { decodeSqlValue, encodeSqlValue } from './column-version.js';
import { buildAllPendingCapturesScanBounds, buildPendingCaptureKey, parsePendingCaptureKey } from './keys.js';

/** The rows of one table a transaction changed. */
export interface NotedTable {
	readonly schema: string;
	/** The table's name as the transaction left it. */
	readonly table: string;
	/**
	 * The table's generation (`metadata/table-identity.ts`), which survives a rename and
	 * ends with a drop. Absent when nothing had been filed for the table yet. A capture
	 * still queued can make it out of date, so it is a hint beside the name.
	 */
	readonly generation?: string;
	/** The primary key's column names, in key order: the layout of the keys below. */
	readonly keyColumns: readonly string[];
	/** Keys of the rows inserted or updated. */
	readonly written: ReadonlyArray<SqlValue[]>;
	/** Keys of the rows deleted. */
	readonly deleted: ReadonlyArray<SqlValue[]>;
}

/** What one local transaction changed. */
export interface PendingCapture {
	readonly schemaEvents: readonly DatabaseSchemaChangeEvent[];
	readonly tables: readonly NotedTable[];
}

/** A note on disk. */
export interface PendingCaptureNote {
	readonly sequence: number;
	/** The parts it is stored in, as numbered in their keys. */
	readonly parts: readonly number[];
	readonly capture: PendingCapture;
}

/**
 * Roughly how much key data one part holds, in bytes. Keeps a bulk load from becoming one
 * very large value, which costs an LSM or IndexedDB store more than several smaller ones.
 */
const PART_SIZE = 1024 * 1024;

/** The JSON form of a {@link NotedTable}. */
interface StoredTable {
	schema: string;
	table: string;
	generation?: string;
	keyColumns: readonly string[];
	written: unknown[][];
	deleted: unknown[][];
}

interface StoredPart {
	schemaEvents: readonly DatabaseSchemaChangeEvent[];
	tables: StoredTable[];
}

/**
 * NOTE: assumes one running manager per metadata store, as the clock and the change log do.
 * A second one (another browser tab) would take the first one's notes for those of a stopped
 * run, and could reuse their numbers. If sync ever supports several at once, scope notes to
 * the run that wrote them.
 */
export class PendingCaptureStore {
	private nextSequence = 1;

	constructor(private readonly kv: KVStore) {}

	/**
	 * Read the notes an earlier run left, oldest first, and continue numbering after them.
	 * Called once, before the first {@link write}. An unreadable part is logged and left on disk.
	 */
	async load(): Promise<PendingCaptureNote[]> {
		const notes = new Map<number, { parts: number[]; schemaEvents: DatabaseSchemaChangeEvent[]; tables: NotedTable[] }>();
		for await (const entry of this.kv.iterate(buildAllPendingCapturesScanBounds())) {
			const parsed = parsePendingCaptureKey(entry.key);
			if (!parsed) {
				console.error('[Sync] Unparseable pending-capture key, skipped');
				continue;
			}
			this.nextSequence = Math.max(this.nextSequence, parsed.sequence + 1);
			let part: PendingCapture;
			try {
				part = decodePart(entry.value);
			} catch (error) {
				console.error(`[Sync] Unreadable pending-capture note ${parsed.sequence}, skipped; the changes it names may never reach other devices:`, error);
				continue;
			}
			const note = notes.get(parsed.sequence) ?? { parts: [], schemaEvents: [], tables: [] };
			notes.set(parsed.sequence, note);
			note.parts.push(parsed.part);
			note.schemaEvents.push(...part.schemaEvents);
			note.tables.push(...part.tables);
		}
		return [...notes].map(([sequence, { parts, ...capture }]) => ({ sequence, parts, capture }));
	}

	/**
	 * Write a note, resolving once it is on disk. The parts are separate writes: one that
	 * fails, or a process that stops, leaves a partial note of a transaction that then
	 * never commits, and such a note records nothing.
	 */
	async write(capture: PendingCapture): Promise<PendingCaptureNote> {
		const sequence = this.nextSequence++;
		const values = encodeParts(capture);
		for (const [part, value] of values.entries()) {
			await this.kv.put(buildPendingCaptureKey(sequence, part), value, { sync: true });
		}
		return { sequence, parts: [...values.keys()], capture };
	}

	/**
	 * Stage the end of `note` into the batch that records it: `kept` takes its place, or,
	 * when that is empty, nothing does. Returns the note as that batch leaves it.
	 */
	settleBatch(batch: WriteBatch, note: PendingCaptureNote, kept: PendingCapture): PendingCaptureNote {
		const values = isEmptyCapture(kept) ? [] : encodeParts(kept);
		for (const [part, value] of values.entries()) batch.put(buildPendingCaptureKey(note.sequence, part), value);
		for (const part of note.parts) {
			if (part >= values.length) batch.delete(buildPendingCaptureKey(note.sequence, part));
		}
		return { sequence: note.sequence, parts: [...values.keys()], capture: kept };
	}

	/** Delete a note whose transaction needed no recording. */
	async discard(note: PendingCaptureNote): Promise<void> {
		const batch = this.kv.batch();
		this.settleBatch(batch, note, { schemaEvents: [], tables: [] });
		await batch.write();
	}
}

export function isEmptyCapture(capture: PendingCapture): boolean {
	return capture.schemaEvents.length === 0 && capture.tables.length === 0;
}

/** Split a capture into stored values of about {@link PART_SIZE} each. */
function encodeParts(capture: PendingCapture): Uint8Array[] {
	const parts: StoredPart[] = [];
	let size = 0;
	const startPart = (schemaEvents: readonly DatabaseSchemaChangeEvent[]): StoredPart => {
		const part: StoredPart = { schemaEvents, tables: [] };
		parts.push(part);
		size = 0;
		return part;
	};

	let part = startPart(capture.schemaEvents);
	for (const { written, deleted, ...table } of capture.tables) {
		let stored: StoredTable | undefined;
		for (const kind of ['written', 'deleted'] as const) {
			for (const key of kind === 'written' ? written : deleted) {
				if (size >= PART_SIZE) {
					part = startPart([]);
					stored = undefined;
				}
				if (!stored) {
					stored = { ...table, written: [], deleted: [] };
					part.tables.push(stored);
				}
				stored[kind].push(key.map(encodeSqlValue));
				size += approximateSize(key);
			}
		}
	}
	const encoder = new TextEncoder();
	return parts.map(value => encoder.encode(JSON.stringify(value)));
}

function approximateSize(key: readonly SqlValue[]): number {
	let size = 0;
	for (const value of key) size += typeof value === 'string' || value instanceof Uint8Array ? value.length + 8 : 16;
	return size;
}

function decodePart(value: Uint8Array): PendingCapture {
	const { schemaEvents, tables } = JSON.parse(new TextDecoder().decode(value)) as StoredPart;
	return {
		schemaEvents,
		tables: tables.map(({ written, deleted, ...table }) => ({
			...table,
			written: written.map(key => key.map(decodeSqlValue)),
			deleted: deleted.map(key => key.map(decodeSqlValue)),
		})),
	};
}
