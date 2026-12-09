/**
 * Shared helpers for rules that anchor on a bare table-access leaf reached
 * through admissible wrappers (`rule-key-set-seek`, `index-nested-loop`).
 *
 * Every caller replaces the leaf with a *restriction of itself* — the rows it
 * already returned, minus some — so the peel admits exactly the wrappers that
 * commute with that substitution: Alias (renames only), trivial Project (bare
 * column refs), Filter (two row-level predicates commute), and Distinct. For a
 * row-level predicate `p`, `Distinct(σ_p(R)) = σ_p(Distinct(R))`:
 * Distinct is a set operation over whole rows and `σ_p` tests one row at a
 * time, so neither cares which ran first. Note the admission criterion is
 * commutation with a restriction, NOT multiplicity preservation — a Distinct
 * collapses duplicates, which is why it is sound here and why a limit (whose
 * own peel lives in `rule-monotonic-limit-pushdown`) must still decline on one.
 *
 * The one requirement the peel itself cannot check: the restriction's column
 * must survive to `chainRoot`'s output, since a trivial Project or a Distinct
 * can expose fewer columns than the leaf. Each caller enforces it independently
 * — `index-nested-loop`'s `resolvePairs` and `rule-key-set-seek`'s
 * `resolveSeekColumns` both require the key attribute to be a leaf column AND
 * an output column of the chain root.
 *
 * Still declining: an Aggregate, a Sort, a set operation — these change row
 * identity, or (for Sort) carry an emission order a seek would not reproduce.
 */

import type { PlanNode, RelationalPlanNode } from '../../nodes/plan-node.js';
import { isRelationalNode } from '../../nodes/plan-node.js';
import { SeqScanNode, IndexScanNode, IndexSeekNode } from '../../nodes/table-access-nodes.js';
import { AliasNode } from '../../nodes/alias-node.js';
import { ProjectNode } from '../../nodes/project-node.js';
import { FilterNode } from '../../nodes/filter.js';
import { DistinctNode } from '../../nodes/distinct-node.js';
import { ColumnReferenceNode } from '../../nodes/reference.js';
import type { BestAccessPlanRequest, ColumnMeta, PredicateConstraint } from '../../../vtab/best-access-plan.js';
import type { TableSchema } from '../../../schema/table.js';

/** A bare table-access leaf: a full walk (SeqScan) or an index walk (IndexScan). */
export type AccessLeafNode = SeqScanNode | IndexScanNode;

/**
 * {@link AccessLeafNode} widened with a constrained seek leaf. An `IndexSeekNode`'s
 * `FilterInfo` is the sole enforcer of the predicates recorded in its
 * `pushedConstraints`, so a caller admitting one must either re-apply them above
 * its rewrite (`rule-key-set-seek`) or re-offer them to the module and re-apply
 * whatever it declines (`index-nested-loop`).
 */
export type SeekableAccessLeafNode = AccessLeafNode | IndexSeekNode;

/**
 * A Project is "trivial" iff every projection is a bare ColumnReferenceNode —
 * it preserves row count, order, and attribute ids. Same predicate as
 * `rule-monotonic-limit-pushdown`.
 */
export function isTrivialProject(project: ProjectNode): boolean {
	return project.projections.every(p => p.node instanceof ColumnReferenceNode);
}

/**
 * Walk down from `chainRoot` toward the access leaf, descending only through
 * Alias / trivial Project / Filter / Distinct wrappers, admitting constrained
 * seek leaves as well as every-row walks. Returns null when anything else
 * appears before an admissible leaf.
 *
 * Every caller must be able to honour an `IndexSeekNode`'s pushed predicates
 * (see {@link SeekableAccessLeafNode}); a caller that cannot must decline on
 * that leaf itself.
 */
export function peelToSeekableAccessLeaf(chainRoot: RelationalPlanNode): SeekableAccessLeafNode | null {
	let cursor: RelationalPlanNode = chainRoot;
	let safety = 16;
	while (safety-- > 0) {
		if (cursor instanceof SeqScanNode || cursor instanceof IndexScanNode || cursor instanceof IndexSeekNode) return cursor;
		if (cursor instanceof AliasNode) {
			cursor = cursor.source;
			continue;
		}
		if (cursor instanceof ProjectNode && isTrivialProject(cursor)) {
			cursor = cursor.source;
			continue;
		}
		if (cursor instanceof FilterNode) {
			cursor = cursor.source;
			continue;
		}
		// A Distinct commutes with restricting the leaf (see the module header):
		// de-duplicating the surviving rows gives the same set either way. This is
		// what lets the existence-flag LEFT join built by
		// `exists-in-select-decorrelation` — whose fan-out guard tops the inner side
		// with a Distinct — reach its leaf and be priced as a per-outer-row seek
		// instead of one cached full scan.
		if (cursor instanceof DistinctNode) {
			cursor = cursor.source;
			continue;
		}
		return null;
	}
	return null;
}

/**
 * Rebuild the chain `chainRoot → … → oldLeaf` with `oldLeaf` replaced by
 * `newLeaf`, reconstructing each intermediate node via `withChildren` (same
 * shape as `rule-monotonic-limit-pushdown`'s rebuildChain).
 */
export function rebuildChain(
	chainRoot: RelationalPlanNode,
	oldLeaf: RelationalPlanNode,
	newLeaf: RelationalPlanNode,
): RelationalPlanNode {
	if (chainRoot === oldLeaf) {
		return newLeaf;
	}
	const newChildren: PlanNode[] = chainRoot.getChildren().map(child =>
		isRelationalNode(child) ? rebuildChain(child, oldLeaf, newLeaf) : child);
	return chainRoot.withChildren(newChildren) as RelationalPlanNode;
}

/** Build the probe request `createIndexBasedAccess` would (identical `columns` mapping). */
export function buildProbeRequest(
	tableSchema: TableSchema,
	tableRows: number | undefined,
	filters: readonly PredicateConstraint[],
): BestAccessPlanRequest {
	return {
		columns: tableSchema.columns.map((col, index) => ({
			index,
			name: col.name,
			type: col.logicalType,
			isPrimaryKey: col.primaryKey || false,
			isUnique: col.primaryKey || false,
		} as ColumnMeta)),
		filters,
		estimatedRows: tableRows,
	};
}
