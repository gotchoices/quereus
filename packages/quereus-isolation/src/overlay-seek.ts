import type { ColumnSchema, FilterInfo, IndexDescriptor, IndexKeyColumn, LogicalType, SqlValue, TableIndexSchema } from '@quereus/quereus';
import { IndexConstraintOp, hasSemanticOrdering, normalizeCollationName, pkKeyCollationName } from '@quereus/quereus';
import { makeSecondaryIndexEqSeekFilter } from './filter-info.js';

/**
 * The equality seeks of the overlay's own copy of a merged secondary read's index that
 * together return every staged live row the read's window can admit, or undefined when the
 * read must full-scan the overlay instead. An empty list means no row can match (every seek
 * value is NULL).
 *
 * The seeks return a SUPERSET of the window's rows, never the window itself: the caller
 * still skips tombstones and applies the window matcher to each candidate, so a seek that
 * ignores trailing bounds or extra `in (…)` values, or an overlay module that answers with
 * every row, stays correct.
 *
 * A plan exists only when all of these hold:
 *  - the access path is a secondary `index` walked by `eqSeek` or `multiSeek`;
 *  - `overlayIndexes` holds an index of exactly the path's name (the memory module resolves
 *    a seek's index name case-sensitively) whose key columns equal the descriptor's — an
 *    index name the underlying minted for one plan (lamina's `_compound_…`) matches nothing;
 *  - the EQ constraints bind a leading prefix of the key, each seeked column comparing
 *    the same way in the overlay index as in the window ({@link seeksAsWindowCompares}).
 *
 * NOTE: range plans (`rangeSeek`, `prefixRangeSeek`, `multiRangeSeek`) keep the full scan,
 * as do unordered paths and `moduleSeek`. If staged-row volume makes range reads hot, extend
 * this to range seeks of the overlay index.
 */
export function planOverlayIndexSeeks(
	filterInfo: FilterInfo,
	overlayIndexes: readonly TableIndexSchema[] | undefined,
	columns: readonly ColumnSchema[] | undefined,
): FilterInfo[] | undefined {
	const path = filterInfo.accessPath;
	if (path?.kind !== 'index' || path.index.role !== 'secondary') return undefined;
	if (path.plan !== 'eqSeek' && path.plan !== 'multiSeek') return undefined;

	const index = overlayIndexes?.find(i => i.name === path.index.name);
	if (!index || !sameKeyColumns(index, path.index)) return undefined;

	const eqValues = eqValuesByColumn(filterInfo);
	const prefix: SqlValue[][] = [];
	for (const keyColumn of path.index.keyColumns) {
		const values = eqValues.get(keyColumn.columnIndex);
		if (!values || !seeksAsWindowCompares(keyColumn, columns?.[keyColumn.columnIndex])) break;
		prefix.push(values);
	}
	if (prefix.length === 0) return undefined;
	return seekPrefixes(prefix).map(values => makeSecondaryIndexEqSeekFilter(index, values));
}

/** Whether `index` is keyed exactly as `descriptor`: same columns, order, direction and collation. */
function sameKeyColumns(index: TableIndexSchema, descriptor: IndexDescriptor): boolean {
	return index.columns.length === descriptor.keyColumns.length
		&& index.columns.every((c, i) => {
			const kc = descriptor.keyColumns[i];
			return c.index === kc.columnIndex
				&& !!c.desc === !!kc.desc
				&& collationOrBinary(c.collation) === collationOrBinary(kc.collation);
		});
}

/**
 * The EQ values the read binds per column. Several on one column form an `in (…)` set —
 * how the planner writes a multi-seek. A composite multi-seek's keys (a cross product, or
 * the key list of an OR of whole keys) are taken here as one value set per column, which
 * seeks a superset of them; the window matcher narrows it back to whole keys.
 */
function eqValuesByColumn(filterInfo: FilterInfo): Map<number, SqlValue[]> {
	const byColumn = new Map<number, SqlValue[]>();
	for (const { constraint, argvIndex } of filterInfo.constraints) {
		if (argvIndex <= 0 || constraint.op !== IndexConstraintOp.EQ) continue;
		const values = byColumn.get(constraint.iColumn) ?? [];
		values.push(filterInfo.args[argvIndex - 1]);
		byColumn.set(constraint.iColumn, values);
	}
	return byColumn;
}

/**
 * Whether an equality seek on `keyColumn` returns every row the window matcher calls
 * equal. The window compares a non-moduleSeek column under the index key column's
 * collation, else the column's declared one (`IsolatedTable.constraintComparator`); the
 * overlay index BTree, which {@link sameKeyColumns} has matched to the descriptor, orders
 * under `collation ?? BINARY`. A semantic-ordering column (TIMESPAN, JSON) compares by the
 * type's `compare` in the window, and whether an overlay module's seek agrees is not
 * guaranteed, so it is not seeked.
 */
function seeksAsWindowCompares(keyColumn: IndexKeyColumn, column: ColumnSchema | undefined): boolean {
	if (!column || hasSemanticOrdering(column.logicalType)) return false;
	const seekCollation = collationOrBinary(keyColumn.collation);
	if (seekCollation !== collationOrBinary(keyColumn.collation ?? column.collation)) return false;
	return keyHonorsCollation(column.logicalType, seekCollation);
}

/**
 * True when an index over a column of `logicalType`, keyed under `collation`, holds two
 * values under one key exactly when `collation` calls them equal — so an equality seek
 * returns every row equal to the probe under that collation:
 *
 *  - BINARY → yes; BINARY equality is byte identity, which every backend's key preserves.
 *  - a never-text column (`integer`, `real`, `blob`) → yes; its keys are type-native and
 *    no collation is involved.
 *  - otherwise yes only when the column's type applies the collation (`text`, `any`): a
 *    collation-blind text-capable type (`json`, the temporal types) keys hard-BINARY, so a
 *    probe for `'B@X'` would miss a stored `'b@x'` that `collation` calls equal.
 */
export function keyHonorsCollation(logicalType: LogicalType | undefined, collation: string): boolean {
	const name = collationOrBinary(collation);
	if (name === 'BINARY') return true;
	const keyed = pkKeyCollationName(logicalType === undefined ? undefined : { logicalType, collation: name });
	if (keyed === undefined) return true;
	return collationOrBinary(keyed || undefined) === name;
}

/**
 * The key prefixes to seek. When every prefix column carries one value, one seek binds them
 * all. Otherwise — an `in (…)` list on some column — one seek per distinct value of the
 * leading column alone, leaving the other columns to the window: seeking the per-column
 * cross product could multiply into many seeks.
 *
 * A NULL seek value matches nothing (the window rejects NULL), so it is never seeked.
 * Only exact duplicates collapse; two values equal only under the collation ('a' and 'A'
 * under NOCASE) seek twice, and the caller drops the repeated rows by primary key.
 */
function seekPrefixes(prefix: readonly SqlValue[][]): SqlValue[][] {
	if (prefix.every(values => values.length === 1)) {
		const values = prefix.map(v => v[0]);
		return values.includes(null) ? [] : [values];
	}
	return [...new Set(prefix[0])].filter(v => v !== null).map(v => [v]);
}

function collationOrBinary(collation: string | undefined): string {
	return normalizeCollationName(collation ?? 'BINARY');
}
