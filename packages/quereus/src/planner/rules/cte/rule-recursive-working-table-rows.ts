/**
 * Rule: Recursive Working-Table Rows
 *
 * Required Characteristics:
 * - Node is a RecursiveCTENode whose base case has a known row count
 *
 * Applied When:
 * - A reference to this recursion's working table does not carry that count yet
 *
 * Benefits: The recursive case reads its working table through an
 * `InternalRecursiveCTERefNode`, which cannot know how many rows it will find. Without an
 * estimate, join selection prices it at `tuning.defaultRowEstimate`, and a climb that
 * starts from one row scans the whole joined table in every round instead of seeking.
 * The first round reads exactly the base case's rows, so that count is stamped.
 *
 * An unknown base count is left unknown. References are matched on the table descriptor,
 * so another recursion's working table, and a view write's captured keys (read back
 * through the same node class), are never touched.
 *
 * An inner recursion whose own base case reads the OUTER working table is visited before
 * the outer references are stamped, so its base count is still unknown here and its
 * working table keeps the default. Harmless: that is the plan it had without this rule.
 * Join order inside the recursive case (`quickpick-join-enumeration`, same pass, run on
 * the way up) is likewise settled before the stamp lands.
 *
 * NOTE: the count is the base case's own, not a multiple of it (PostgreSQL assumes the
 * working table averages 10 times the start rows). It is measured rather than invented,
 * and is an upper bound on every round of a climb through a key. For a descent, later
 * rounds can be larger, so a very wide tree seeks where a scan per round is cheaper (93 ms
 * against 25 ms, measured in memory on a root with 2,999 children). Storage with a real
 * per-seek delay pays more (from the declared presets, not measured: 3,000 seeks at
 * `browserIdb`'s 1 ms is about 3 s, against about 30 ms per scan). If wide descents
 * regress, try a tuning multiplier here first. The plain nested loop, whose cost is a
 * product of its sides, is guarded separately by `nestedLoopSideRows`.
 */

import { createLogger } from '../../../common/logger.js';
import type { PlanNode } from '../../nodes/plan-node.js';
import type { OptContext } from '../../framework/context.js';
import { InternalRecursiveCTERefNode } from '../../nodes/internal-recursive-cte-ref-node.js';
import { RecursiveCTENode } from '../../nodes/recursive-cte-node.js';
import { physicalSourceRows } from '../../util/row-estimates.js';
import { rewriteNodes } from '../../util/rewrite-nodes.js';

const log = createLogger('optimizer:rule:recursive-working-table-rows');

export function ruleRecursiveWorkingTableRows(node: PlanNode, _context: OptContext): PlanNode | null {
	if (!(node instanceof RecursiveCTENode)) return null;

	const base = node.baseCaseQuery;
	const baseRows = physicalSourceRows(base.physical, base);
	if (baseRows === undefined) return null;

	const recursiveCase = rewriteNodes(node.recursiveCaseQuery, (_original, rebuilt) =>
		rebuilt instanceof InternalRecursiveCTERefNode && rebuilt.workingTableDescriptor === node.tableDescriptor
			? rebuilt.withEstimatedRows(baseRows)
			: rebuilt);
	if (recursiveCase === node.recursiveCaseQuery) return null;

	log('Sized the working table of %s at %d rows', node.cteName, baseRows);
	const [baseCase, , ...limits] = node.getChildren();
	return node.withChildren([baseCase, recursiveCase, ...limits]);
}
