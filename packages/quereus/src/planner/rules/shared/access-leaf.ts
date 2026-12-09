/**
 * Shared helpers for rules that anchor on a bare table-access leaf reached
 * through admissible wrappers (`rule-key-set-seek`, `index-nested-loop`).
 *
 * Every caller replaces the leaf with a *restriction of itself* — the rows it
 * already returned, minus some — so the peel admits exactly the wrappers that
 * commute with that substitution: Alias (renames only), trivial Project (bare
 * column refs), Filter (two row-level predicates commute), and Distinct. For a
 * row-level predicate `p`, `Distinct(σ_p(R)) = σ_p(Distinct(R))`:
 * de-duplication compares whole rows against one another and `σ_p` tests one
 * row at a time, so neither cares which ran first. Note the admission criterion
 * is commutation with a restriction, NOT multiplicity preservation — a Distinct
 * collapses duplicates, which is why it is sound here and why a limit (whose
 * own peel lives in `rule-monotonic-limit-pushdown`) must still decline on one.
 *
 * The one requirement the peel itself cannot check: the restriction's column
 * must survive to `chainRoot`'s output, since a trivial Project or a Distinct
 * can expose fewer columns than the leaf. For both rewriting callers it holds by
 * PROVENANCE rather than by an explicit test — each resolves its restriction
 * column from a join equi-pair extracted against the chain root's own
 * `getAttributes()`, then requires that same attribute id to be a leaf column
 * (`index-nested-loop`'s `resolvePairs`, `rule-key-set-seek`'s
 * `resolveSeekColumns`), and an id present in both sets survived every wrapper
 * between them. A caller that derives its restriction from anywhere else must
 * check this itself.
 *
 * Still declining: an Aggregate and the set operations (UNION / INTERSECT /
 * EXCEPT), which a leaf-level restriction does not in general commute with; and
 * a Sort, kept out as unneeded rather than unsound — a Sort re-orders whatever
 * rows reach it, but no caller has a shape that gains from descending one, and a
 * Sort inside a per-outer-row inner would re-sort on every outer row.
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
		// Admitted on the commutation argument in the module header. The shape that
		// needs it is `exists-in-select-decorrelation`'s existence-flag LEFT join,
		// whose fan-out guard tops the inner side with a Distinct: without this arm
		// the join is priced only as a plain loop over a full scan and the whole
		// inner table ends up materialized behind a CacheNode.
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
