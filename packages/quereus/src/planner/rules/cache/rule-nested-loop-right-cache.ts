/**
 * Rule: Nested-Loop Right-Side Cache Injection
 *
 * Required Characteristics:
 * - Node is a logical JoinNode that survived physical selection — i.e. a
 *   nested-loop join (equi-joins were already lowered to hash/merge, which
 *   materialize their build side on their own).
 * - Join type is left-driven (`inner` / `left` / `cross` / `semi` / `anti`):
 *   the runtime re-opens the right pipeline once per left row
 *   (`emitLoopJoin.driveFromLeft`). `right` / `full` drive from the right and
 *   scan each side once, so caching their right side only wastes memory.
 * - Right side is pure (no side effects — that is the mutating-subquery-cache
 *   rule's job), deterministic, uncorrelated, and small enough to materialize.
 * - "Uncorrelated" is asked below any correlated Filter / Project / Alias nodes at the
 *   top of the right side: `Filter(b.v < <outer>.x, scan b)` becomes
 *   `Filter(b.v < <outer>.x, Cache(scan b))`. See {@link cacheTarget}.
 *
 * Applied When:
 * - A pure right side would otherwise be re-scanned N times, one full scan per
 *   left row. Wrapping it in a run-once CacheNode replays the buffer instead.
 *
 * Benefits: Turns N full right-side scans into one scan + N buffer replays —
 * decisive on a high-per-read-latency vtab where each reopen costs I/O.
 */

import { createLogger } from '../../../common/logger.js';
import { PlanNode, type RelationalPlanNode } from '../../nodes/plan-node.js';
import { PlanNodeType } from '../../nodes/plan-node-type.js';
import type { OptContext } from '../../framework/context.js';
import { CacheNode } from '../../nodes/cache-node.js';
import { AliasNode } from '../../nodes/alias-node.js';
import { FilterNode } from '../../nodes/filter.js';
import { ProjectNode } from '../../nodes/project-node.js';
import { JoinNode } from '../../nodes/join-node.js';
import { TableAccessNode } from '../../nodes/table-access-nodes.js';
import { PlanNodeCharacteristics, CapabilityDetectors, CachingAnalysis } from '../../framework/characteristics.js';
import { isCorrelatedSubquery } from '../../cache/correlation-detector.js';

const log = createLogger('optimizer:rule:nested-loop-right-cache');

/**
 * A CTE reference (NOT_MATERIALIZED CTEs re-emit an inlined sub-plan; recursive
 * refs stream from a working table) manages its own row-context lifetime as it
 * iterates. Eagerly materializing such a right side via a CacheNode drains and
 * tears that context down before the join's ON-condition reads it, producing a
 * runtime "no row context" error (and, for shared inlined scans, corrupting the
 * outer loop's own context). Caching a CTE-backed right side is also low value:
 * a materialized CTE is already a buffer, and a NOT_MATERIALIZED one re-scans
 * cheap local state. So skip any right side whose subtree touches CTE machinery.
 *
 * NOTE: this is a CacheNode/CTEReference runtime-emit interaction, not a
 * planner-only limitation — the sibling mutating-subquery-cache rule shares it
 * but rarely fires on CTE right sides. See the ticket handoff for the follow-up.
 */
const CTE_NODE_TYPES: ReadonlySet<PlanNodeType> = new Set([
	PlanNodeType.CTEReference,
	PlanNodeType.CTE,
	PlanNodeType.RecursiveCTE,
	PlanNodeType.InternalRecursiveCTERef,
]);

/** True iff `node` or any descendant is a CTE-machinery node (see above). */
function subtreeTouchesCte(node: PlanNode): boolean {
	const stack: PlanNode[] = [node];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (CTE_NODE_TYPES.has(current.nodeType)) return true;
		for (const child of current.getChildren()) {
			stack.push(child);
		}
	}
	return false;
}

/**
 * Best available row estimate for the buffer the CacheNode would hold: the
 * LARGEST estimate anywhere in the right subtree.
 *
 * We can't just read `right.physical.estimatedRows`. Two gaps make the top of
 * the subtree read too low:
 *  - Not every node propagates the physical estimate. The single-source relays, the
 *    join family, the set operations, the async gathers, the CTE nodes and the write
 *    pipeline all do (`physicalSourceRows` / `setOperationRowsFrom` /
 *    `gatherRowsFrom`), but a node outside that set — a recursive CTE, a
 *    `SequencingNode`, a `BlockNode` — still stamps nothing, so the subtree top can
 *    be `undefined` while the leaf underneath has a count.
 *  - An access leaf's `physical.estimatedRows` is the *table* row count, but the
 *    module's own access-plan estimate (getBestAccessPlan `rows`, the true "how
 *    many rows will this scan hand back" — e.g. a high-latency vtab reporting
 *    60000) lives only in `filterInfo.indexInfoOutput.estimatedRows`.
 * Taking the subtree max over both signals is a conservative upper bound that
 * keeps the memory gate sound (never under-counts a large source into a cache).
 *
 * NOTE: this over-estimates a large base scan that a selective Filter shrinks —
 * output rows may be few, yet the max reflects the pre-filter scan. That biases
 * toward NOT caching such a right side (a missed optimization, never a memory
 * hazard). If a real workload wants those cached, read the subtree top instead of
 * the max — the Filter's own physical estimate now carries the post-filter count.
 */
function estimateRightRows(node: PlanNode): number | undefined {
	let max: number | undefined;
	const consider = (rows: number | undefined): void => {
		if (rows !== undefined && Number.isFinite(rows)) {
			max = max === undefined ? rows : Math.max(max, rows);
		}
	};
	const stack: PlanNode[] = [node];
	while (stack.length > 0) {
		const current = stack.pop()!;
		consider(current.physical?.estimatedRows);
		if (current instanceof TableAccessNode) {
			consider(Number(current.filterInfo.indexInfoOutput.estimatedRows));
		}
		for (const child of current.getChildren()) {
			stack.push(child);
		}
	}
	return max;
}

/** A node that maps each source row on its own and restarts with nothing carried over. */
type RowWrapper = FilterNode | ProjectNode | AliasNode;

function isRowWrapper(node: RelationalPlanNode): node is RowWrapper {
	return node instanceof FilterNode || node instanceof ProjectNode || node instanceof AliasNode;
}

/**
 * The part of a nested loop's right side a `CacheNode` would wrap: `right` itself, or,
 * when `right` is correlated, what lies beneath its correlated Filters, Projects and
 * Aliases.
 *
 * `rule-join-predicate-pushdown` moves `b.v < <enclosing row>.x` onto the `b` branch. When
 * no index serves that conjunct it stays there as a Filter, and judging the branch as a
 * whole would leave `b` uncached and re-read once per left row. The peeled nodes run above
 * the buffer, so they still see the current outer row. An uncorrelated node is not peeled:
 * its output is as reusable as its input. The result may itself be correlated (a seek on an
 * outer value); {@link canCacheNestedLoopRight} declines that.
 */
function cacheTarget(right: RelationalPlanNode): RelationalPlanNode {
	let target = right;
	while (isRowWrapper(target) && isCorrelatedSubquery(target)) {
		target = target.source;
	}
	return target;
}

/** Rebuild `right` with `replacement` where {@link cacheTarget} found `target`. */
function replaceCacheTarget(
	right: RelationalPlanNode,
	target: RelationalPlanNode,
	replacement: RelationalPlanNode,
): RelationalPlanNode {
	if (right === target) return replacement;
	const [source, ...scalars] = right.getChildren();
	return right.withChildren([
		replaceCacheTarget(source as RelationalPlanNode, target, replacement),
		...scalars,
	]) as RelationalPlanNode;
}

/**
 * Would this join's right side be wrapped in a `CacheNode` by
 * {@link ruleNestedLoopRightCache}? The single source of truth for that
 * question: the rule below calls it and then builds the node, and
 * `rule-join-physical-selection` calls it to decide whether a plain nested loop
 * pays its inner side's first-row latency ONCE (cached: one open plus N buffer
 * replays) or once per outer row (uncached: N re-opens). Neither caller may
 * restate any of the gates.
 *
 * Every gate is a decline; the comments on each explain what it protects.
 */
export function canCacheNestedLoopRight(node: JoinNode, context: OptContext): boolean {
	// Driver gate: only the left-driven join types re-scan the right side.
	// `right` / `full` buffer the left side once and scan the right side once
	// (`emitLoopJoin.driveFromRight`), so caching their right side is pure waste.
	// NOTE: inner/left/cross fully drain the right per left row, so the run-once
	// cache (streamWithCache only retains its buffer once a consumer drains the
	// source to completion — see shared-cache.ts) fills on the first left row and
	// replays thereafter. Semi/anti `break` on the first match (emitLoopJoin
	// driveFromLeft), so a matched left row abandons the partial buffer and the
	// next row re-scans; their buffer only lands after the first *unmatched* left
	// row drains the right in full. Caching them is still never a regression
	// (same reopen count until the buffer fills, a win after), just data-dependent
	// rather than the guaranteed replay inner/cross/left get.
	if (node.joinType === 'right' || node.joinType === 'full') {
		return false;
	}

	const right = node.right;
	const target = cacheTarget(right);

	// Already cached (e.g. by cte / in-subquery / mutating-subquery cache).
	if (CapabilityDetectors.isCached(target) && target.isCached()) {
		return false;
	}

	// Purity gate: side effects are the mutating-subquery-cache rule's job.
	// Double-wrapping a write would change nothing and only burn memory.
	if (PlanNodeCharacteristics.subtreeHasSideEffects(right)) {
		return false;
	}

	// Determinism gate: a non-deterministic right side (e.g. `random()`) must be
	// re-evaluated per left row to preserve today's observable behavior; caching
	// would freeze the first scan's values across every subsequent left row.
	if (!PlanNodeCharacteristics.isDeterministic(right)) {
		return false;
	}

	// Correlation gate: a target that references left attributes, or an enclosing
	// query's (a parameterized/lateral seek produced by predicate pushdown), is
	// re-parameterized per outer row and MUST NOT be cached. Note the plain
	// `a JOIN b ON a.x > b.y` case is *uncorrelated*: the ON predicate is a
	// separate JoinNode.condition child, not inside the right subtree — so the
	// bare right access has no external refs and is cacheable.
	// NOTE: a range seek on an enclosing query's column (`b.id < <outer>.x` over a cross or
	// theta join) is declined here and re-read once per left row, although it is constant
	// within one run of the join. On memory tables it still beat one cached full scan
	// (3x faster, 5x the rows read). If it shows up on a high-latency module, buffer it per
	// run of the join instead of per statement.
	if (isCorrelatedSubquery(target)) {
		return false;
	}

	// CTE-safety gate: eagerly materializing a CTE-backed right side breaks the
	// join's row-context at runtime (see subtreeTouchesCte above).
	if (subtreeTouchesCte(right)) {
		return false;
	}

	// Size gate (memory safety): materializing an unbounded right side trades I/O
	// for memory. Respect the existing nested-loop caching threshold.
	// NOTE: admits on size alone, blind to the right side's storage latency. A
	// remote inner with a per-row latency (`physical.expectedRowLatencyMs`) makes
	// each re-open cost a full paged read, so caching it is worth far more than
	// caching an in-process side of the same size — and the physical-selection
	// rule already prices that difference (`readMs` per re-open). If a remote
	// inner just over `maxRightRowsForCaching` ever shows up re-reading per outer
	// row, let a declared latency raise the row cap here.
	const estimatedRows = estimateRightRows(right) ?? context.tuning.defaultRowEstimate;
	if (estimatedRows > context.tuning.join.maxRightRowsForCaching) {
		log('Right side too large to cache (%d rows > %d), skipping',
			estimatedRows, context.tuning.join.maxRightRowsForCaching);
		return false;
	}

	return true;
}

/**
 * Is this join's right side opened ONCE per join rather than once per outer row?
 * True two ways: it is already materialized (a `CacheNode` from this rule on an
 * earlier visit, or from the cte / in-subquery / mutating-subquery caches — all
 * of which scan once and replay a buffer), or {@link canCacheNestedLoopRight}
 * says this rule is about to make it so.
 *
 * `rule-join-physical-selection` asks THIS question, not the cacheability one:
 * the two differ exactly on an already-cached right side, which
 * `canCacheNestedLoopRight` declines (nothing left to do) but which pays its
 * first-row latency once, not per outer row. Pricing that side per outer row
 * made the selection rule re-visit a join this rule had just improved, re-price
 * its nested loop as if the cache were not there, and convert it to a hash join
 * — discarding the cache and landing on the costlier plan.
 */
export function nestedLoopRightOpensOnce(node: JoinNode, context: OptContext): boolean {
	const target = cacheTarget(node.right);
	if (CapabilityDetectors.isCached(target) && target.isCached()) return true;
	return canCacheNestedLoopRight(node, context);
}

export function ruleNestedLoopRightCache(node: PlanNode, context: OptContext): PlanNode | null {
	// Only logical JoinNodes reach here uncached. By PostOptimization,
	// join-physical-selection has already converted every equi-join it wanted to
	// hash/merge (those materialize their build side), so any surviving logical
	// JoinNode IS a nested loop — the exact structural signal we need.
	if (!(node instanceof JoinNode)) {
		return null;
	}

	if (!canCacheNestedLoopRight(node, context)) {
		return null;
	}

	const target = cacheTarget(node.right);

	log('Caching pure nested-loop right side (%s)', node.joinType);

	// Memory strategy mirrors the sibling mutating-subquery-cache rule. The
	// CacheNode keeps buffering past its threshold (which only triggers a
	// misestimate warning), so the right side is scanned once whatever its size.
	// Spill is unreachable under `canCacheNestedLoopRight`'s size gate
	// (maxRightRowsForCaching < cache.spillThreshold), so 'memory' is the only
	// live choice here.
	const threshold = CachingAnalysis.getCacheThreshold(target, context.tuning);
	const cached = new CacheNode(target.scope, target, 'memory', threshold);
	const newRight = replaceCacheTarget(node.right, target, cached);

	// Reconstruct via withChildren, NOT the raw JoinNode constructor: withChildren
	// threads usingColumns AND existence through verbatim, so existence match-flag
	// columns survive the rebuild (the manual constructor drops `existence`).
	return node.withChildren(
		node.condition ? [node.left, newRight, node.condition] : [node.left, newRight],
	);
}
