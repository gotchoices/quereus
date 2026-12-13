/**
 * Typed identity of the index an access plan iterates.
 *
 * The planner records its chosen index twice: as the free-text `FilterInfo.idxStr`
 * wire format (see `idx-str.ts`) and as the structured {@link AccessPath} on
 * `FilterInfo.accessPath`. Consumers that care about *what the index is* — most
 * importantly anything that must merge or compare rows in the scan's emission
 * order — read the structured form. `idxStr` remains the text projection consumed
 * by module runtimes.
 */

import { quereusError } from '../common/errors.js';
import { normalizeCollationName } from '../util/comparison.js';
import { StatusCode } from '../common/types.js';
import type { TableSchema } from '../schema/table.js';
import type { BestAccessPlanResult } from './best-access-plan.js';

/** One key column of an index, expressed table-relative. */
export interface IndexKeyColumn {
	/** 0-based index into `TableSchema.columns`. */
	readonly columnIndex: number;
	/** true ⇒ this key column is ordered descending within the index. */
	readonly desc: boolean;
	/** Declared collation name for this key column; undefined ⇒ BINARY. */
	readonly collation?: string;
}

/**
 * Structured identity of the index an access plan iterates.
 *
 * `name` is the module's own name for the index and is what appears in `idxStr`;
 * it may be a per-plan alias that resolves to nothing in the table schema. `role`
 * is therefore authoritative, not the name: a descriptor with `role: 'primary'`
 * IS the table's primary key however it is named.
 */
export interface IndexDescriptor {
	readonly name: string;
	readonly role: 'primary' | 'secondary';
	/** The index's FULL key columns, in index order (not just the seek prefix). */
	readonly keyColumns: readonly IndexKeyColumn[];
	/** true ⇒ a walk of this index yields at most one row per distinct key. */
	readonly unique: boolean;
	/**
	 * true ⇒ the SCAN walks this index in REVERSE of its declared `keyColumns`
	 * order (an `ORDER BY … DESC` over an ascending index). Absent/false ⇒ forward.
	 *
	 * This is the one place scan DIRECTION is modelled structurally, so an
	 * emission-order consumer (the isolation overlay's merged read) can walk the
	 * reversed stream correctly. It is also the only place such a consumer looks: a
	 * module that walks an index in reverse MUST set it, whatever its `idxStr` or
	 * per-plan index name (lamina) also records, or the overlay merges a reversed
	 * underlying stream against a forward comparator.
	 */
	readonly reverse?: boolean;
}

/**
 * Which seek/scan strategy the planner chose over an {@link IndexDescriptor}.
 * One-to-one with the `plan=N` codes carried in `idxStr`.
 *
 * Scan DIRECTION is not part of the plan KIND. A module runtime reads it from the
 * `reverse=1` `idxStr` parameter (`idxStrWalksReverse`, idx-str.ts), which the planner
 * stamps from {@link IndexDescriptor.reverse} — the one source of the fact. An
 * emission-order consumer reads the descriptor directly.
 */
export type IndexPlanKind =
	| 'scan'             // plan=0 — ordered walk, no bounds
	| 'eqSeek'           // plan=2
	| 'rangeSeek'        // plan=3
	| 'multiSeek'        // plan=5 (IN list)
	| 'multiRangeSeek'   // plan=6 (OR_RANGE)
	| 'prefixRangeSeek'  // plan=7
	| 'moduleSeek';      // plan=8 (BestAccessPlanResult.moduleSeekFilters: a conjunction the module enforces)

/** Structured description of the access path chosen for one table reference. */
export type AccessPath =
	| { readonly kind: 'fullScan' }
	| { readonly kind: 'empty' }
	| { readonly kind: 'index'; readonly index: IndexDescriptor; readonly plan: IndexPlanKind }
	/**
	 * The plan named an index the engine could not resolve, and the module supplied no
	 * `indexDescriptor` for it. Consumers that need the index identity (to merge in scan
	 * order, say) MUST fail loudly rather than guess — an unresolved secondary index
	 * merged as if it were the primary key silently reorders rows.
	 */
	| { readonly kind: 'unresolvedIndex'; readonly indexName: string; readonly plan: IndexPlanKind }
	/**
	 * The plan walks a module-named index the engine cannot describe, and claims no order
	 * (no `providesOrdering`, no `monotonicOn`), so nothing above relies on its emission
	 * order — the planner kept any `Sort` it needed. Only a `moduleSeek` plan is recorded this
	 * way: a multi-dimensional index answering a box query emits in an order no
	 * {@link IndexDescriptor} can state. A consumer that merges by sort key must merge it as a
	 * set rather than refuse it.
	 */
	| { readonly kind: 'unorderedIndex'; readonly indexName: string; readonly plan: IndexPlanKind };

/**
 * The index plan an access path walks, or undefined when the path names no index
 * (`fullScan` / `empty`) or no path was recorded at all.
 *
 * Answers every index kind: a consumer asking "is this a multi-seek?" cares about the
 * access SHAPE, which an `unresolvedIndex` or `unorderedIndex` describes just as faithfully
 * as a resolved one — only the index identity is missing there.
 */
export function accessPathPlan(accessPath: AccessPath | undefined): IndexPlanKind | undefined {
	if (!accessPath) return undefined;
	switch (accessPath.kind) {
		case 'index':
		case 'unresolvedIndex':
		case 'unorderedIndex':
			return accessPath.plan;
		default:
			return undefined;
	}
}

/** The canonical name the engine uses for a table's primary-key index in `idxStr`. */
export const PRIMARY_INDEX_NAME = '_primary_';

/** The name physical plan nodes use for the primary-key index (`IndexScanNode.indexName`). */
export const PRIMARY_PHYSICAL_INDEX_NAME = 'primary';

/** True when `name` is one of the two spellings the engine uses for the primary key. */
export function isPrimaryIndexName(name: string): boolean {
	return name === PRIMARY_INDEX_NAME || name === PRIMARY_PHYSICAL_INDEX_NAME;
}

/**
 * True when a walk of `seek` emits in the same order as a walk of `walk` — the
 * question an emission-order consumer actually has, which `name` does not answer:
 * a module may name each access plan uniquely (so two plans over one index in one
 * statement do not overwrite each other in its plan registry), so one index arrives
 * under several spellings and a name comparison declines every one of them.
 *
 * Scan DIRECTION is a precondition on all three arms below: `reverse` is the one
 * structural record of it ({@link IndexDescriptor.reverse}), so two descriptors that
 * disagree on it emit in OPPOSITE orders whatever their key columns agree about.
 *
 * Three arms, in order:
 *   1. same `name` — the historical answer, so every forward-walk plan accepted
 *      before this helper existed stays accepted unchanged;
 *   2. both `role: 'primary'` — the documented authority on {@link IndexDescriptor}:
 *      a descriptor with `role: 'primary'` IS the table's primary key however it is
 *      spelled, so two of them describe the same key columns in the same order;
 *   3. both single-column with the same key column — same `columnIndex`, same `desc`,
 *      and the same collation. Collation must be compared here: `PhysicalProperties.ordering`
 *      is collation-blind (`{column, desc}` only), so two indexes on one column under
 *      different collations emit in DIFFERENT orders while advertising the same
 *      `ordering`, and an order claim made from this predicate would be wrong.
 *
 * Deliberately says nothing about multi-column agreement beyond arm 2: a caller that
 * needs a composite claim must argue it for the shape it has.
 */
export function imposesSameOrder(walk: IndexDescriptor, seek: IndexDescriptor): boolean {
	if ((walk.reverse === true) !== (seek.reverse === true)) return false;
	if (walk.name === seek.name) return true;
	if (walk.role === 'primary' && seek.role === 'primary') return true;
	if (walk.keyColumns.length !== 1 || seek.keyColumns.length !== 1) return false;
	return sameKeyColumnOrder(walk.keyColumns[0], seek.keyColumns[0]);
}

/** Whether two key columns impose the same order: same column, same direction, same comparator. */
function sameKeyColumnOrder(a: IndexKeyColumn, b: IndexKeyColumn): boolean {
	return a.columnIndex === b.columnIndex
		&& (a.desc === true) === (b.desc === true)
		&& normalizeCollationName(a.collation ?? 'BINARY') === normalizeCollationName(b.collation ?? 'BINARY');
}

/**
 * The table's primary key as an {@link IndexDescriptor}, named `_primary_`.
 *
 * Returns undefined for a table with no declared primary key: a descriptor with an
 * empty `keyColumns` describes nothing, and every consumer that would read it wants
 * a full scan instead.
 */
export function primaryKeyDescriptor(tableSchema: TableSchema): IndexDescriptor | undefined {
	const pkCols = tableSchema.primaryKeyDefinition ?? [];
	if (pkCols.length === 0) return undefined;
	return {
		name: PRIMARY_INDEX_NAME,
		role: 'primary',
		keyColumns: pkCols.map(col => ({
			columnIndex: col.index,
			desc: col.desc === true,
			collation: col.collation,
		})),
		unique: true,
	};
}

/**
 * Resolve the structured identity of `indexName` for this plan. Resolution order:
 *   1. `accessPlan.indexDescriptor`, when the module supplied one naming this index.
 *   2. `indexName` is `_primary_` or `primary` ⇒ {@link primaryKeyDescriptor}.
 *   3. Case-insensitive hit in `tableSchema.indexes`.
 *   4. undefined — the caller emits `{ kind: 'unresolvedIndex' }` and logs.
 *
 * `indexName` is taken explicitly rather than read off `accessPlan.indexName`: the
 * ordering-only arm of `rule-select-access-path` walks `accessPlan.orderingIndexName`
 * and the legacy arms hardcode `_primary_`, so the name that lands in `idxStr` is not
 * always `accessPlan.indexName`. The descriptor must describe the index actually walked.
 *
 * There is deliberately no prefix rule: a secondary index genuinely named
 * `_primary_extra` resolves via the schema lookup as `role: 'secondary'`.
 */
export function resolveIndexDescriptor(
	tableSchema: TableSchema,
	accessPlan: BestAccessPlanResult,
	indexName: string,
): IndexDescriptor | undefined {
	const supplied = accessPlan.indexDescriptor;
	if (supplied && supplied.name === indexName) return supplied;
	return schemaIndexDescriptor(tableSchema, indexName);
}

/**
 * The forward descriptor the table SCHEMA gives `indexName`: {@link primaryKeyDescriptor}
 * for either primary-key spelling, else a case-insensitive hit in `tableSchema.indexes`,
 * else undefined. Steps 2–4 of {@link resolveIndexDescriptor}.
 */
function schemaIndexDescriptor(tableSchema: TableSchema, indexName: string): IndexDescriptor | undefined {
	if (isPrimaryIndexName(indexName)) return primaryKeyDescriptor(tableSchema);

	const lowered = indexName.toLowerCase();
	const schemaIndex = tableSchema.indexes?.find(idx => idx.name.toLowerCase() === lowered);
	if (!schemaIndex) return undefined;

	return {
		name: schemaIndex.name,
		role: 'secondary',
		keyColumns: schemaIndex.columns.map(col => ({
			columnIndex: col.index,
			desc: col.desc === true,
			collation: col.collation,
		})),
		unique: schemaIndex.unique === true,
	};
}

/**
 * The schema's descriptor for `indexName` with `reverse: true` — what a module returns as
 * `indexDescriptor` when it serves a required ordering by walking that index backwards.
 *
 * `indexName` must be the name the plan carries (`indexName` / `orderingIndexName`), since
 * the engine matches a supplied descriptor to the walked index by name. Throws for a name
 * the schema cannot resolve: a module claiming a reversed walk of an index it cannot
 * describe has a bug, and an unresolved reverse claim would be walked forwards.
 */
export function reversedIndexDescriptor(tableSchema: TableSchema, indexName: string): IndexDescriptor {
	const forward = schemaIndexDescriptor(tableSchema, indexName);
	if (!forward) {
		quereusError(
			`Cannot reverse index '${indexName}' of table '${tableSchema.name}': the schema has no such index`,
			StatusCode.INTERNAL,
		);
	}
	// Keep the plan's spelling: `resolveIndexDescriptor` matches a supplied descriptor by name.
	return { ...forward, name: indexName, reverse: true };
}

/**
 * Validate a module-supplied {@link IndexDescriptor} against the plan that carries it
 * and the request it answers. Called from `validateAccessPlan`; separated so the rules
 * stay readable.
 *
 * The descriptor must name the index the plan actually drives. That is `indexName` for
 * a seek plan; an ordering-only plan sets `orderingIndexName` alone, so accept either.
 */
export function validateIndexDescriptor(
	descriptor: IndexDescriptor,
	indexName: string | undefined,
	orderingIndexName: string | undefined,
	columnCount: number,
): void {
	const expected = indexName ?? orderingIndexName;
	if (expected === undefined) {
		quereusError(
			`indexDescriptor '${descriptor.name}' supplied but the plan names no index via indexName or orderingIndexName`,
			StatusCode.FORMAT,
		);
	}
	if (descriptor.name !== expected) {
		quereusError(
			`indexDescriptor.name '${descriptor.name}' must equal the plan's index name '${expected}'`,
			StatusCode.FORMAT,
		);
	}
	if (descriptor.keyColumns.length === 0) {
		quereusError(
			`indexDescriptor '${descriptor.name}' must declare at least one key column`,
			StatusCode.FORMAT,
		);
	}
	for (const keyColumn of descriptor.keyColumns) {
		if (keyColumn.columnIndex < 0 || keyColumn.columnIndex >= columnCount) {
			quereusError(
				`Invalid indexDescriptor key column index ${keyColumn.columnIndex}, must be 0-${columnCount - 1}`,
				StatusCode.FORMAT,
			);
		}
	}
}
