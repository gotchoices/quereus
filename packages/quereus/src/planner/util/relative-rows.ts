/**
 * A join side's row count for RELATIVE comparison — defined even where nobody
 * measured anything.
 *
 * A never-analyzed table's scan reports `undefined` (see `row-estimates.ts`), and
 * that blank propagates: a Filter over it, a join over that, an aggregate over the
 * join all read `undefined` too, so a consumer that defaults the blank side flat
 * forgets that a filter has already narrowed it. This walker instead starts the
 * unknown LEAF at the shared no-statistics default and carries that figure up
 * through each operator with the operator's own shared formula, so a filtered
 * side of an unknown table compares smaller than the unfiltered table beside it.
 *
 * The figure is relative, not an estimate the plan records: only join selection
 * reads it, to compare candidates against each other. Everywhere else an unknown
 * stays `undefined`, so the gates that deliberately refuse on unknown keep
 * refusing.
 *
 * Lives apart from `row-estimates.ts` because it dispatches on node classes, and
 * those node modules import `row-estimates.ts`.
 */

import type { PlanNode, RelationalPlanNode } from '../nodes/plan-node.js';
import { DEFAULT_FILTER_SELECTIVITY, FilterNode } from '../nodes/filter.js';
import { JoinNode } from '../nodes/join-node.js';
import { BloomJoinNode } from '../nodes/bloom-join-node.js';
import { MergeJoinNode } from '../nodes/merge-join-node.js';
import { AggregateNode } from '../nodes/aggregate-node.js';
import { HashAggregateNode } from '../nodes/hash-aggregate.js';
import { StreamAggregateNode } from '../nodes/stream-aggregate.js';
import { InternalRecursiveCTERefNode } from '../nodes/internal-recursive-cte-ref-node.js';
import { RecursiveCTENode } from '../nodes/recursive-cte-node.js';
import { joinPhysicalRows } from '../nodes/join-utils.js';
import { costedRows, filterRowsFrom, physicalSourceRows } from './row-estimates.js';

/**
 * Rows `side` is priced at in a relative comparison: its physical estimate when
 * known, else `unknownLeafRows` at each unknown leaf carried up through the
 * side's operators. Floored at one row through `costedRows`, so a measured (or
 * relayed) 0 prices the way every cost site prices it.
 */
export function relativeRows(side: RelationalPlanNode, unknownLeafRows: number): number {
	return costedRows(relayedRows(side, unknownLeafRows), unknownLeafRows);
}

/**
 * Rows to price `side` at in the PLAIN nested-loop cost, given the `rows` every other
 * candidate prices it at (from {@link relativeRows}): the same figure, except that a side
 * whose rows come from a recursion is never priced below `unknownLeafRows`.
 *
 * A recursion's estimate is its base-case count, which is what the first round holds;
 * later rounds, and the finished CTE, can hold far more. The plain nested loop multiplies
 * its two sides, so choosing it on a first-round count of 1 costs a scan of the other
 * side per row once the recursion grows. Hash, merge and index-nested-loop are linear in
 * the recursive side, so an under-count costs them a bounded factor and they take it as is.
 */
export function nestedLoopSideRows(side: RelationalPlanNode, rows: number, unknownLeafRows: number): number {
	if (rows >= unknownLeafRows) return rows;
	return isSizedFromRecursionStart(side) ? unknownLeafRows : rows;
}

/**
 * Can `root`'s relative row count rest on a recursion's base-case count? True over a
 * working-table reference stamped with that count, and over any finished recursion:
 * `relayedRows` prices one through its base case even when no count was recorded (an
 * ungrouped aggregate over a never-analyzed table relays one row).
 *
 * NOTE: also true above an operator that bounds the recursion again (`max(id)` over it,
 * `limit 1`), where the small count is right. Such a side gets a hash join over one row
 * instead of a nested loop, which costs little; if it ever matters, stop the walk at a
 * node that provably emits one row.
 */
function isSizedFromRecursionStart(root: PlanNode): boolean {
	const seen = new Set<PlanNode>([root]);
	for (const node of seen) {
		if (node instanceof RecursiveCTENode) return true;
		if (node instanceof InternalRecursiveCTERefNode && node.estimatedRows !== undefined) return true;
		for (const child of node.getChildren()) seen.add(child);
	}
	return false;
}

// NOTE: recursive, unlike the iterative `PlanNode.physical` fold — it descends only
// through nodes with no known count, so depth is bounded by a side's unknown chain,
// far below the ~30,000 frames that overflow (test/planner/plan-node-traversal.spec.ts).
// If deep generated plans ever reach join selection with unknown leaves, convert to
// a worklist walk (`PlanNode.computePostOrder`).
function relayedRows(node: RelationalPlanNode, unknownLeafRows: number): number {
	const known = physicalSourceRows(node.physical, node);
	if (known !== undefined) return known;

	if (node instanceof FilterNode) {
		return filterRowsFrom(
			relayedRows(node.source, unknownLeafRows),
			node.selectivity ?? DEFAULT_FILTER_SELECTIVITY,
		) ?? unknownLeafRows;
	}
	// Key coverage (`analyzeJoinKeyCoverage`) is not re-derived: the heuristic
	// alone is close enough for a figure that is only ever compared.
	if (node instanceof JoinNode || node instanceof BloomJoinNode || node instanceof MergeJoinNode) {
		return joinPhysicalRows(
			node.joinType,
			undefined,
			relayedRows(node.left, unknownLeafRows),
			relayedRows(node.right, unknownLeafRows),
		) ?? unknownLeafRows;
	}
	if (node instanceof AggregateNode || node instanceof HashAggregateNode || node instanceof StreamAggregateNode) {
		return node.rowsFrom(relayedRows(node.source, unknownLeafRows)) ?? unknownLeafRows;
	}
	// Any other single-relation node (Alias, Project, Sort, Cache, Distinct,
	// LimitOffset, …) at most passes its source's rows through: an upper bound,
	// which is all a relative comparison needs. A finished recursive CTE is the
	// exception — its one relation is the base case, so this is a lower bound there;
	// `nestedLoopSideRows` keeps that from choosing a plain nested loop.
	const relations = node.getRelations();
	if (relations.length === 1) return relayedRows(relations[0], unknownLeafRows);
	return unknownLeafRows;
}
