/**
 * Do a join's right-side facts hold across the whole join, or only within one evaluation
 * of the right side?
 *
 * A functional dependency and a unique key both compare *pairs of rows*. A nested loop
 * re-evaluates its right side for each left row, so when that evaluation depends on the
 * left row, a claim the right side makes is proved only between rows of ONE evaluation:
 * `json_each(T.j)` numbers its rows from 0 in every call, so its key `id` repeats across
 * the calls for different `T` rows. See docs/invariants.md § OPT-066.
 *
 * Claims about a single row — equivalence classes, constant bindings, domain constraints,
 * inclusion dependencies — are unaffected: they hold in every row of every evaluation.
 */

import type { PlanNode, RelationalPlanNode } from '../nodes/plan-node.js';
import { AliasNode } from '../nodes/alias-node.js';
import { FilterNode } from '../nodes/filter.js';
import { ProjectNode } from '../nodes/project-node.js';
import { RetrieveNode } from '../nodes/retrieve-node.js';
import { SortNode } from '../nodes/sort.js';
import { TableAccessNode } from '../nodes/table-access-nodes.js';
import { readsColumnsOf } from '../cache/correlation-detector.js';
import { PlanNodeCharacteristics } from '../framework/characteristics.js';

/**
 * True when `right`, as the right side of a join against `left`, may return different
 * rows for different left rows AND its keys / FDs may hold only within one evaluation.
 *
 * A non-deterministic right side counts even when it reads nothing from `left`: a nested
 * loop does not cache it, so `(select id, random() as r from V)` pairs one `id` with a
 * different `r` for each left row.
 */
export function factsHoldPerLeftRowOnly(right: RelationalPlanNode, left: RelationalPlanNode): boolean {
	return !PlanNodeCharacteristics.isDeterministic(right) || !isSubsetOfFixedRelation(right, left);
}

/**
 * Does every evaluation of `right` return rows of one relation that is the same for all
 * left rows? Then that relation's keys and FDs hold across evaluations too.
 *
 * Reading the left side is not disqualifying by itself. The inner side of an
 * index-nested-loop join reads it through its seek keys and still returns rows of one
 * stored table; treating it as per-left-row would lose that table's key above the join.
 *
 * The Filter and table-access cases are sound only because neither node turns a left-row
 * value into an "at most one row" fact: `computeCoveredKeysForConstraints` skips correlated
 * constraints, and `IndexSeekNode.computePhysical` declines the singleton when a seek key
 * holds a column reference. A node that did would have to leave this list.
 *
 * Unlisted node types answer false, which loses facts but never invents one.
 * NOTE: `peelToSeekableAccessLeaf` also puts a seek under a Distinct, so that join loses the
 * right side's keys. If a plan is worse for it, add DistinctNode here, after checking a
 * NOCASE column: each evaluation may keep a different spelling of one value.
 */
function isSubsetOfFixedRelation(right: RelationalPlanNode, left: RelationalPlanNode): boolean {
	let node = right;
	while (readsColumnsOf(node, left)) {
		if (node instanceof TableAccessNode) return true;
		if (!keepsRowsOfItsSource(node, left)) return false;
		node = node.source;
	}
	return true;
}

/** A node whose rows are its source's rows — some dropped, reordered, or mapped by expressions that do not read `left`. */
function keepsRowsOfItsSource(
	node: PlanNode,
	left: RelationalPlanNode,
): node is FilterNode | AliasNode | SortNode | RetrieveNode | ProjectNode {
	if (node instanceof ProjectNode) {
		return !node.projections.some(projection => readsColumnsOf(projection.node, left));
	}
	return node instanceof FilterNode
		|| node instanceof AliasNode
		|| node instanceof SortNode
		|| node instanceof RetrieveNode;
}
