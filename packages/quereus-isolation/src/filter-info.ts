import type { FilterInfo, IndexDescriptor, SqlValue, TableIndexSchema } from '@quereus/quereus';
import { PRIMARY_INDEX_NAME, makeFullScanFilterInfo, makeIndexEqSeekFilterInfo } from '@quereus/quereus';

/**
 * Creates a FilterInfo for a full table scan (no constraints).
 *
 * Shared by the overlay-merge read paths, the ALTER/DROP INDEX overlay
 * migrations, and the commit flush — a single definition keeps the several
 * scan sites from drifting. Delegates to the engine's builder so the overlay
 * scans present the same access path the planner would.
 */
export { makeFullScanFilterInfo };

/**
 * Creates a FilterInfo for a primary key point lookup (equality on all PK
 * columns). Produces O(log n) lookups instead of O(n) full scans.
 *
 * The overlay always names its primary-key index `_primary_`, so the descriptor is
 * built here rather than resolved from a schema.
 *
 * This is a seek REQUEST, not a contract — the module never claimed these constraints
 * through `getBestAccessPlan`, so it may answer with any superset of the requested rows,
 * and no engine sits above a direct `query()` call to reapply them. Callers must verify
 * each returned row's key; see {@link probeRowByPk} in `pk-probe.ts`, which is how every
 * primary-key probe in this package consumes the answer.
 */
export function makePkPointLookupFilter(pkIndices: readonly number[], pk: readonly SqlValue[]): FilterInfo {
	const index: IndexDescriptor = {
		name: PRIMARY_INDEX_NAME,
		role: 'primary',
		keyColumns: pkIndices.map(columnIndex => ({ columnIndex, desc: false })),
		unique: true,
	};
	return makeIndexEqSeekFilterInfo(index, pkIndices, pk);
}

/**
 * Creates a FilterInfo for an equality seek over a secondary `index`, binding its leading
 * `prefix.length` key columns, in INDEX-KEY order (`index.columns[i]`), to `prefix`. A
 * prefix shorter than the key seeks every row whose leading columns match; the memory
 * module serves both shapes from the one `eqSeek` plan. Produces an O(log n) index lookup
 * for the isolation layer's UNIQUE-conflict check and merged secondary reads instead of a
 * full scan.
 *
 * Like {@link makePkPointLookupFilter}, this is a seek REQUEST rather than a contract:
 * a module that ignores the `idxStr` index hint may return the whole table, and nothing
 * between here and the module reapplies the equalities as a residual. Every caller
 * re-checks each returned row itself (the UNIQUE match, the merged read's window) — it
 * stays correct because of that check, not because the equalities are enforced.
 */
export function makeSecondaryIndexEqSeekFilter(index: TableIndexSchema, prefix: readonly SqlValue[]): FilterInfo {
	const descriptor: IndexDescriptor = {
		name: index.name,
		role: 'secondary',
		keyColumns: index.columns.map(c => ({ columnIndex: c.index, desc: !!c.desc, collation: c.collation })),
		unique: index.unique === true,
	};
	const seekColumnIndexes = index.columns.slice(0, prefix.length).map(c => c.index);
	return makeIndexEqSeekFilterInfo(descriptor, seekColumnIndexes, prefix);
}

/**
 * `row`'s values for every key column of `index`, in index-key order — which need not
 * match a UNIQUE constraint's `columns` order, so read off the index, never assume the
 * two arrays agree.
 */
export function indexKeyOf(index: TableIndexSchema, row: readonly SqlValue[]): SqlValue[] {
	return index.columns.map(c => row[c.index]);
}
