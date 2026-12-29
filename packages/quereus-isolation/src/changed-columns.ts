import type { Row, SqlValue, TableSchema } from '@quereus/quereus';
import { sqlValueIdentical } from '@quereus/quereus';

/**
 * Which columns of a staged row its transaction changed.
 *
 * An overlay row is a whole row, but most of its columns only repeat what the transaction read.
 * Another connection may have committed new values for those before the flush, so the flush
 * must know which columns are this transaction's own. Each overlay row carries that in a private
 * column right after the deletion marker, as a JSON list of column ids, or NULL for "every
 * column" (an inserted, replaced, moved or revived row, a deletion, a caller that sent no list).
 *
 * The list lives in the row, so `rollback to savepoint` restores it with the row, and an
 * `alter table` carries it along.
 *
 * Ids, not positions: dropping a column moves positions, also in rows a savepoint still holds.
 * Ids, not names: after `rename column a to b` and `rename column c to a`, a list naming `a`
 * would point at the wrong column, and the transaction's own change to the first one would be lost.
 */
export interface OverlayColumnIds {
	/** The id of the data column at each position. */
	readonly ids: number[];
	/** The id the next added column gets; an id is never used twice. */
	nextId: number;
	/**
	 * Columns added in mid-transaction with a value computed per row. A staged row's value was
	 * computed from the staged row, so it can differ from the committed row's; it counts as
	 * changed in every list.
	 *
	 * NOTE: also in lists of rows first staged after the column was added, where another
	 * connection's commit to that column is then overwritten. If that ever matters, store in each
	 * list the `nextId` of the moment the row was staged and compare against it.
	 */
	readonly computedPerRow: Set<number>;
}

/** Ids for an overlay whose data columns have not changed shape since it was created. */
export function createColumnIds(columnCount: number): OverlayColumnIds {
	return { ids: Array.from({ length: columnCount }, (_, i) => i), nextId: columnCount, computedPerRow: new Set() };
}

/**
 * The stored form of `UpdateArgs.changedColumns`. NULL, meaning every column, when the caller sent
 * no list or named a column the table does not have.
 */
export function encodeChangedColumns(
	changedColumns: readonly string[] | undefined,
	schema: TableSchema,
	columnIds: OverlayColumnIds,
): string | null {
	if (!changedColumns) return null;
	const ids: number[] = [];
	for (const name of changedColumns) {
		const position = schema.columnIndexMap.get(name.toLowerCase());
		if (position === undefined) return null;
		ids.push(columnIds.ids[position]);
	}
	return JSON.stringify(ids);
}

/** The list for a row staged with `stored` and now updated again with `added`. */
export function unionChangedColumns(stored: SqlValue | undefined, added: string | null): string | null {
	if (typeof stored !== 'string' || added === null) return null;
	if (stored === added) return stored;
	return JSON.stringify([...new Set([...parseIds(stored), ...parseIds(added)])]);
}

/**
 * The positions a stored list names in the table's present layout, or undefined for "every
 * column". A column the table no longer has is left out: nothing of that change is left to write.
 */
export function changedColumnPositions(
	stored: SqlValue | undefined,
	columnIds: OverlayColumnIds | undefined,
): ReadonlySet<number> | undefined {
	if (typeof stored !== 'string' || !columnIds) return undefined;
	const changed = new Set([...parseIds(stored), ...columnIds.computedPerRow]);
	return new Set(columnIds.ids.flatMap((id, position) => changed.has(id) ? [position] : []));
}

/** Follows an ADD COLUMN that put the new column at `position`. (A rename moves no id.) */
export function insertColumnId(columnIds: OverlayColumnIds, position: number, computedPerRow: boolean): void {
	const id = columnIds.nextId++;
	columnIds.ids.splice(position, 0, id);
	if (computedPerRow) columnIds.computedPerRow.add(id);
}

/** Follows a DROP COLUMN of the column at `position`. */
export function removeColumnId(columnIds: OverlayColumnIds, position: number): void {
	columnIds.ids.splice(position, 1);
}

/**
 * `committed` with the `changed` positions taken from `staged`. Returns `staged` itself when that
 * is the same row, which it is unless another connection changed one of the other columns.
 */
export function mergeOntoCommitted(staged: Row, committed: Row, changed: ReadonlySet<number>): Row {
	const isSame = staged.every((value, i) => changed.has(i) || sqlValueIdentical(value, committed[i]));
	return isSame ? staged : staged.map((value, i) => changed.has(i) ? value : committed[i]);
}

function parseIds(stored: string): number[] {
	return JSON.parse(stored) as number[];
}
