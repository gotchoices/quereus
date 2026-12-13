/**
 * Rule: Mutating Subquery Cache Injection
 *
 * Required Characteristics:
 * - Node must be a join operation (JoinCapable interface)
 * - Right side must contain operations with side effects (readonly=false)
 * - Right side must not already be cached
 *
 * Applied When:
 * - Join has mutating operations on right side that could be executed multiple times
 *
 * Benefits: Prevents mutating subqueries from being executed multiple times in nested loop joins
 */

import { createLogger } from '../../../common/logger.js';
import { PlanNode } from '../../nodes/plan-node.js';
import type { OptContext } from '../../framework/context.js';
import { CacheNode } from '../../nodes/cache-node.js';
import { JoinNode } from '../../nodes/join-node.js';
import { PlanNodeCharacteristics, CapabilityDetectors, CachingAnalysis, type JoinCapable } from '../../framework/characteristics.js';

const log = createLogger('optimizer:rule:mutating-subquery-cache');

export function ruleMutatingSubqueryCache(node: PlanNode, context: OptContext): PlanNode | null {
	// Guard: node must support join operations
	if (!CapabilityDetectors.isJoin(node)) {
		return null;
	}

	// Skip physical join nodes — they already materialize the build side,
	// so caching is inherent and we must not replace them with logical JoinNodes.
	if (!(node instanceof JoinNode)) {
		return null;
	}

	log('Checking join operation for side effects on right side');

	// Get join-specific characteristics
	const joinNode = node as JoinCapable;
	const rightSide = joinNode.getRightSource();

	// NOTE: this rule once ran a private walk that descended `getRelations()` as well
	// as `getChildren()` ("preserved for compatibility"); for a relational node the
	// two lists overlap, so every subtree below the join was re-walked twice per
	// level — 32x per level on a stack of nested views, 32 s to plan one keyed read.
	// Do not re-add that descent: every node whose `getRelations()` is not a subset of
	// its `getChildren()` hides only a `TableReferenceNode` (Insert / Delete / Update
	// / DmlExecutor / ConstraintCheck / AddConstraint / AlterTable, per OPT-009), a
	// bare table reference carries no side effects, and each of those nodes but
	// `ConstraintCheckNode` declares `readonly: false` on itself, so the walk stops
	// there before any descent matters. `rule-predicate-pushdown.ts` records the same
	// survey for the adjacent question. `subtreeHasSideEffects` rather than the
	// constant-time `hasSideEffects`, to keep its defensive belt against a node that
	// fails to forward `readonly` through its own `computePhysical` override.
	const hasSideEffects = PlanNodeCharacteristics.subtreeHasSideEffects(rightSide);
	if (!hasSideEffects) {
		log('Right side does not contain operations with side effects, skipping');
		return null;
	}

	// Check if right side is already cached
	if (CapabilityDetectors.isCached(rightSide) && rightSide.isCached()) {
		log('Right side is already cached, skipping');
		return null;
	}

	log('Detected operations with side effects on right side of join, injecting cache');

	// The CacheNode runs the writing source once and replays its rows; the
	// threshold only sets when an oversized result logs a misestimate warning.
	// NOTE: streaming-first build — a consumer that stops before draining leaves
	// nothing committed, so the next pass re-runs the writes. No such consumer
	// reaches here today (inner/left/cross drain the right per outer row; every
	// semi/anti producer refuses a side-effecting right side). If one ever does,
	// build this CacheNode with `eager: true`.
	const threshold = CachingAnalysis.getCacheThreshold(rightSide, context.tuning);

	// Wrap the right side with a cache node
	const cachedRightSide = new CacheNode(
		rightSide.scope,
		rightSide,
		'memory',
		threshold
	);

	// Create new join node with cached right side
	// Note: We still need to use specific constructor since we don't have a generic join builder yet
	// NOTE: this raw constructor call drops `existence` — a side-effect-bearing
	// right side on a join that also carries `exists … as` flag columns would
	// lose those flags. join-physical-selection skips existence joins, but this
	// rule does not guard them. The sibling rule-nested-loop-right-cache uses
	// `withChildren` (which threads `existence` verbatim) precisely to avoid
	// this; migrate this rule to `withChildren` if existence joins ever reach it.
	const result = new JoinNode(
		node.scope,
		joinNode.getLeftSource(),
		cachedRightSide,
		joinNode.getJoinType(),
		joinNode.getJoinCondition(),
		// Special case: for JOINs, we also need to check if any of the join conditions
		// reference columns from the mutating subquery (via USING clause)
		joinNode.getUsingColumns()
	);

	log('Successfully injected cache for operations with side effects (threshold: %d)', threshold);
	return result;
}
