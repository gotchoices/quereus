import type { Row, SqlValue } from '../common/types.js';
import type { SelfReference } from '../planner/nodes/constraint-check-node.js';

/**
 * Order `items` so that a row comes after the rows it names as its parents under any of
 * `foreignKeys`. Rows that are each other's ancestor go last. `rowOf` gives an item's row
 * as the table stores it.
 *
 * The order is a hint and decides nothing: {@link looseKey} is not the comparison the
 * foreign key makes, so the caller must still judge each row, and judge again the rows
 * whose parent this placed too late.
 */
export function orderParentsFirst<T>(items: readonly T[], rowOf: (item: T) => Row, foreignKeys: readonly SelfReference[]): T[] {
	const missingParents = items.map(() => 0);
	const childrenOf = items.map((): number[] => []);
	for (const { childColumns, parentColumns } of foreignKeys) {
		// Of several rows with one key at most one is stored; waiting for one is enough.
		const holders = new Map(items.map((item, i) => [looseKey(rowOf(item), parentColumns), i]));
		items.forEach((item, child) => {
			const row = rowOf(item);
			if (childColumns.some(column => row[column] === null)) return;
			const parent = holders.get(looseKey(row, childColumns));
			if (parent === undefined || parent === child) return;
			childrenOf[parent].push(child);
			missingParents[child]++;
		});
	}

	const order = items.map((_, i) => i).filter(i => missingParents[i] === 0);
	// Grows while it is walked: a row joins once its last parent has been passed.
	for (const parent of order) {
		for (const child of childrenOf[parent]) {
			if (--missingParents[child] === 0) order.push(child);
		}
	}
	const inCycle = items.map((_, i) => i).filter(i => missingParents[i] > 0);
	return [...order, ...inCycle].map(i => items[i]);
}

/** Text that is the same for most values a foreign key calls equal (1 and '1', 'a' and 'A' under NOCASE). */
function looseKey(row: Row, columns: readonly number[]): string {
	return JSON.stringify(columns.map(column => looseText(row[column])));
}

function looseText(value: SqlValue): string {
	return (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)).toLowerCase();
}
