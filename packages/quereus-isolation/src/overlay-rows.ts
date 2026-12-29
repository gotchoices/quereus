import type { Database, Row, SqlValue, TableSchema, VirtualTable } from '@quereus/quereus';
import { QuereusError, StatusCode, makePkIdentitySerializer } from '@quereus/quereus';
import { makeFullScanFilterInfo } from './filter-info.js';

/**
 * One staged overlay row, decomposed into what consumers of the overlay need: whether it is a
 * deletion marker, its primary key, its data columns with the trailing private columns
 * stripped, and its stored list of changed columns (see `changed-columns.ts`).
 *
 * A tombstone row's `dataRow` carries the PK values and NULL everywhere else — see the
 * tombstone-insert branch of `IsolatedTable.update` — so only its `pk` is meaningful.
 */
export interface OverlayEntry {
	isTombstone: boolean;
	pk: SqlValue[];
	dataRow: Row;
	/** As stored: read it with `changedColumnPositions`. */
	changedColumns: SqlValue | undefined;
}

/** Resolves the tombstone column's position in an overlay table's schema. */
export function resolveTombstoneIndex(overlayTable: VirtualTable, tombstoneColumn: string): number {
	const overlaySchema = overlayTable.tableSchema;
	if (!overlaySchema) {
		throw new QuereusError('Overlay table has no schema', StatusCode.INTERNAL);
	}
	const tombstoneIndex = overlaySchema.columnIndexMap.get(tombstoneColumn.toLowerCase());
	if (tombstoneIndex === undefined) {
		throw new QuereusError(`Tombstone column '${tombstoneColumn}' not found in overlay schema`, StatusCode.INTERNAL);
	}
	return tombstoneIndex;
}

/**
 * Where a staged row keeps its list of changed columns: right after the tombstone. Addressed by
 * position because a table created with a column of the private name keeps that name too.
 */
export function changedColumnsIndex(tombstoneIndex: number): number {
	return tombstoneIndex + 1;
}

/**
 * Reads every staged overlay row into memory, decomposed into {@link OverlayEntry}s.
 *
 * Materializing is bounded by the transaction's own write set, and both consumers need
 * random access to it: the commit flush re-orders deletes ahead of writes, and
 * {@link iterateEffectiveRows} probes it by primary key while streaming the underlying.
 */
export async function collectOverlayEntries(
	overlayTable: VirtualTable,
	tombstoneColumn: string,
	pkIndices: readonly number[],
): Promise<OverlayEntry[]> {
	if (!overlayTable.query) return [];
	const tombstoneIndex = resolveTombstoneIndex(overlayTable, tombstoneColumn);
	return collectEntriesFromRows(overlayTable.query(makeFullScanFilterInfo()), tombstoneIndex, pkIndices);
}

/**
 * Decomposes a stream of overlay-shaped rows (data columns plus the trailing private columns)
 * into {@link OverlayEntry}s. The row-shaped half of {@link collectOverlayEntries}, so the same
 * decomposition serves the live overlay and a savepoint frame of it
 * (`VirtualTable.savepointRowSources`).
 */
export async function collectEntriesFromRows(
	rows: AsyncIterable<Row>,
	tombstoneIndex: number,
	pkIndices: readonly number[],
): Promise<OverlayEntry[]> {
	const entries: OverlayEntry[] = [];
	for await (const overlayRow of rows) {
		entries.push({
			isTombstone: overlayRow[tombstoneIndex] === 1,
			pk: pkIndices.map(i => overlayRow[i]),
			dataRow: overlayRow.slice(0, tombstoneIndex),
			changedColumns: overlayRow[changedColumnsIndex(tombstoneIndex)],
		});
	}
	return entries;
}

/**
 * Builds the primary-key hash key used to align overlay rows with underlying rows.
 *
 * Thin wrapper over `@quereus/quereus`'s {@link makePkIdentitySerializer} — the ONE
 * "are these two primary keys the same row?" recipe, shared with `@quereus/sync`'s
 * `resolvePkKeying` (packages/quereus-sync/src/metadata/pk-identity.ts), which key CRDT
 * metadata for the same rows and must never disagree with this. This wrapper's only job
 * is pulling the collation-normalizer resolver off the `Database` sync has none of.
 */
export function makePkKeySerializer(db: Database, schema: TableSchema): (pk: readonly SqlValue[]) => string {
	return makePkIdentitySerializer(schema, db.getKeyNormalizerResolver());
}

/**
 * Yields the rows the overlay's owning connection would SEE with `entries` as its staged set:
 * the underlying table's committed rows, minus the ones the entries tombstone, superseded by
 * the ones they rewrote, plus the ones they added. With the live overlay's entries that is the
 * connection's current view; with a savepoint frame's entries it is the view `rollback to` that
 * savepoint would restore.
 *
 * These are the streams the isolation layer hands to a row-validating DDL on the underlying
 * module (`IssuerRowSources`), which cannot reach the overlay itself. Row ORDER is unspecified
 * — every consumer is a set-shaped check.
 */
export async function* iterateEffectiveRows(
	underlyingTable: VirtualTable,
	collectEntries: () => Promise<OverlayEntry[]>,
	pkIndices: readonly number[],
	pkKeyOf: (pk: readonly SqlValue[]) => string,
): AsyncIterable<Row> {
	const entries = await collectEntries();
	// Every staged PK shadows its underlying row, tombstone or not: a tombstone drops it,
	// a rewrite replaces it with the overlay's version (yielded below).
	const staged = new Set(entries.map(entry => pkKeyOf(entry.pk)));

	if (underlyingTable.query) {
		for await (const row of underlyingTable.query(makeFullScanFilterInfo())) {
			if (staged.has(pkKeyOf(pkIndices.map(i => row[i])))) continue;
			yield row;
		}
	}

	for (const entry of entries) {
		if (!entry.isTombstone) yield entry.dataRow;
	}
}
