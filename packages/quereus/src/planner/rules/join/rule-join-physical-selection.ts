/**
 * Rule: Join Physical Selection
 *
 * Required Characteristics:
 * - Node must be a logical JoinNode (not already a physical join)
 * - Node must have an equi-join predicate for hash/merge/index-NL consideration
 * - Neither side may read the other's columns (such a side must keep the
 *   nested-loop driver — hash/merge drain one side before the other's rows exist)
 *
 * Applied When:
 * - Logical JoinNode with equi-join predicates where hash join, merge join, or
 *   an index-nested-loop (per-outer-row seek into the inner side, built by
 *   `index-nested-loop.ts`) is cheaper than the plain nested loop
 *
 * Benefits: Replaces the O(n*m) nested loop with an O(n+m) hash/merge join, or
 * with an O(n·seek) index-nested-loop when one side's module can answer an
 * equality seek on the join key. For an INNER join the index-nested-loop is
 * offered in BOTH orientations (seek the right driven by the left, and the
 * mirror: seek the left driven by the right) and the cheaper wins — this rule
 * is the only place a two-table join's orientation can be decided with the
 * module's own seek-versus-scan answers in hand (`rule-join-greedy-commute`'s
 * row-count arm never fires for table-backed inputs, and QuickPick returns
 * immediately for fewer than three relations).
 *
 * Each index-nested-loop orientation whose seek PROVABLY returns at most one
 * row per outer row (`IndexNestedLoopCandidate.atMostOne`) is additionally
 * offered as a one-branch `FanOutLookupJoinNode` in `batched` outer mode —
 * the same seek, driven by the fan-out's cross-row pipelined runtime so many
 * seeks are in flight at once and a high-latency module's round trip is
 * amortized across them. The decision is made HERE, as a priced candidate,
 * not by a later rewrite rule: a post-pass would only ever see index-NL joins
 * that already won at one-seek-at-a-time prices, and under latency those
 * mostly lose to hash join. Batching changes the price, so the price has to
 * be in the comparison. See `tryBatchedIndexNestedLoop`.
 */

import { createLogger } from '../../../common/logger.js';
import type { PlanNode, ScalarPlanNode, RelationalPlanNode, Attribute } from '../../nodes/plan-node.js';
import type { OptContext } from '../../framework/context.js';
import { JoinNode } from '../../nodes/join-node.js';
import { BloomJoinNode, type EquiJoinPair } from '../../nodes/bloom-join-node.js';
import { MergeJoinNode } from '../../nodes/merge-join-node.js';
import { SortNode } from '../../nodes/sort.js';
import { FilterNode } from '../../nodes/filter.js';
import { ColumnReferenceNode } from '../../nodes/reference.js';
import { FanOutLookupJoinNode, type FanOutBranchSpec } from '../../nodes/fanout-lookup-join-node.js';
import type { OptimizerTuning } from '../../optimizer-tuning.js';
import {
	nestedLoopJoinCost,
	hashJoinCost,
	mergeJoinCost,
	batchedIndexNestedLoopJoinCost,
	latencyCost,
} from '../../cost/index.js';
import { toBatchedOuter } from './rule-fanout-batched-outer.js';
import { restoreOutputOrder } from '../../util/attr-order.js';
import { peelToSeekableAccessLeaf } from '../shared/access-leaf.js';
import {
	extractEquiPairs,
	isOrderedOnEquiPairs,
	reorderEquiPairsForMerge,
} from './equi-pair-extractor.js';
import { PlanNodeCharacteristics } from '../../framework/characteristics.js';
import { readsColumnsOf } from '../../cache/correlation-detector.js';
import { nestedLoopSideRows, relativeRows } from '../../util/relative-rows.js';
import {
	tryIndexNestedLoop,
	mirrorEquiPairs,
	mayMirrorIndexNestedLoop,
	type IndexNestedLoopCandidate,
} from './index-nested-loop.js';
import { nestedLoopRightOpensOnce } from '../cache/rule-nested-loop-right-cache.js';

const log = createLogger('optimizer:rule:join-physical-selection');

/**
 * Row count this rule plans a side with — every work and latency term reads it.
 * By PostOptimization both sides are physical access nodes (or wrappers over
 * them) which declare no logical `estimatedRows` getter — the catalog-derived
 * count lives in `physical.estimatedRows` (see planner/util/row-estimates.ts).
 * A side nobody measured is priced relatively (`relativeRows`): the shared
 * no-statistics default at its unknown leaf, narrowed by the filters and joins
 * above it, so a filtered unknown side is not mistaken for the whole table and
 * an unknown table is not mistaken for a small one.
 */
function sideRows(side: RelationalPlanNode, tuning: OptimizerTuning): number {
	return relativeRows(side, tuning.defaultRowEstimate);
}

/**
 * Rows a side pulls from storage when drained once. A side that peels to a
 * single access leaf reads that leaf's whole yield — a Filter above a scan
 * still pulls every row the scan returns, and a Distinct above one de-duplicates
 * rows it has already read, so the side's own (narrowed) estimate would
 * under-count — hence the leaf's count is the honest figure (an unknown leaf at
 * the same default `sideRows` starts from). A side that does not peel (a join,
 * an aggregate) falls back to its own estimate `rows`, which under-counts rows
 * read beneath a filter or aggregate inside it: a known approximation, stated in
 * docs/optimizer-joins.md.
 */
function rowsRead(side: RelationalPlanNode, rows: number, tuning: OptimizerTuning): number {
	const leaf = peelToSeekableAccessLeaf(side);
	if (!leaf) return rows;
	return sideRows(leaf, tuning);
}

/**
 * Wall-clock milliseconds to open a side and drain it once:
 * `firstRowMs + rowsRead × rowMs`, from the subtree's `expectedLatencyMs` and
 * `expectedRowLatencyMs`. 0 for every memory side (both default to 0 when
 * the module's cost profile declares nothing). The leaf peel only runs when a
 * per-row latency is actually declared, so the zero-latency hot path does not
 * pay for it.
 */
function readMs(side: RelationalPlanNode, rows: number, tuning: OptimizerTuning): number {
	const firstRowMs = side.physical.expectedLatencyMs ?? 0;
	const rowMs = side.physical.expectedRowLatencyMs ?? 0;
	if (rowMs === 0) return firstRowMs;
	return firstRowMs + rowsRead(side, rows, tuning) * rowMs;
}

/**
 * Storage latency (milliseconds) the PLAIN nested loop pays for its inner
 * (right) side, given `innerReadMs` — the wall-clock to open and drain that side
 * once: once if that side is opened once per join — already materialized, or
 * about to be wrapped in a `CacheNode` by `rule-nested-loop-right-cache` — and
 * otherwise once per outer row, because the emitter re-opens the inner pipeline
 * for every left row.
 *
 * That question belongs to the cache rule and is answered by its own exported
 * predicate; this rule must never restate the gates behind it. Note it is the
 * open-count question, NOT plain cacheability: this rule re-visits a join the
 * cache rule has already rewritten, and on that visit the right side is cached
 * (so it opens once) while `canCacheNestedLoopRight` reports false (so there is
 * nothing left to wrap).
 *
 * NOTE: the predicate partly describes rules that have not run yet, and answers
 * two cases pessimistically/optimistically:
 *  - An impure right side that `mutating-subquery-cache` (also later in this
 *    pass) will wrap reads as "opens per row" through the purity gate, so the
 *    plain nested loop is over-charged. Unreachable in practice —
 *    index-nested-loop declines an impure inner outright and the hash
 *    build/probe swap refuses too, so the over-charge has no cheaper rival to
 *    hand the win to. If a candidate that tolerates an impure inner ever
 *    appears, teach the predicate about the mutating-subquery rule rather than
 *    duplicating its gates here.
 *  - A semi/anti join breaks out of the inner scan on the first match, so its
 *    cache buffer only lands after the first UNMATCHED outer row (see the driver
 *    gate's own NOTE): a match-heavy semi join really can re-open the inner per
 *    outer row while this charges it once. Optimistic by at most
 *    (outerRows - 1) x latency, in the same direction the work term is already
 *    pessimistic (it charges a full inner scan per outer row for a loop that
 *    breaks early). Revisit together if a high-latency module ever makes
 *    semi/anti plans regress; picking one side of the range is not obviously
 *    better than the other while both terms are this coarse.
 */
function nestedLoopInnerLatency(
	node: JoinNode,
	context: OptContext,
	outerRows: number,
	innerReadMs: number,
): number {
	// Short-circuit before `nestedLoopRightOpensOnce`, whose size gate walks the
	// whole right subtree: with no latency to charge the answer is 0 either way.
	// `innerReadMs` is 0 exactly when BOTH of the inner's hints are 0 (`readMs`),
	// so this tests both. The memory module reports 0 for both, which keeps the
	// walk off the golden-sweep hot path; store tables declare a preset and pay it.
	if (innerReadMs === 0) return 0;
	return nestedLoopRightOpensOnce(node, context) ? innerReadMs : outerRows * innerReadMs;
}

/** A priced one-branch batched fan-out built from an index-nested-loop candidate. */
interface BatchedIndexNestedLoopCandidate {
	readonly node: FanOutLookupJoinNode;
	/** Engine-currency cost INCLUDING the outer side's one drain, comparable with the other totals. */
	readonly cost: number;
}

/**
 * The index-nested-loop candidate re-driven as a one-branch `FanOutLookupJoinNode`
 * in `batched` outer mode, priced — or null when this orientation has no
 * batched candidate. Building the node and asking `toBatchedOuter`'s gates in
 * one step is what keeps the price and the plan from ever disagreeing; a
 * serial fan-out is never entered into the comparison (strictly worse than the
 * join it replaces: per-row forking, no overlap).
 *
 * The branch is the rebuilt inner under a `Filter` carrying the join's ON
 * condition — a fan-out branch has no residual slot, and this is the same
 * construction `rule-fanout-lookup-join` uses for its spine branches. The
 * condition's outer-side column references resolve through
 * `RuntimeContext.context` exactly as the seek's own correlated keys do. A
 * Filter cannot add rows, so it cannot break the at-most-one claim; for a LEFT
 * join, filtering the single row away yields an empty branch, which
 * `atMostOne-left` NULL-pads — LEFT-join semantics. `concurrencyCap` is 1: one
 * branch; the cross-row budget is the batched driver's `outerBatchConcurrency`.
 * `connectionKey` stays unset so the emitter falls back to the active
 * connection, as `rule-fanout-lookup-join` does.
 *
 * Price: `batchedIndexNestedLoopJoinCost` with the number of seeks in flight
 * for one branch — `min(outerBatchConcurrency, maxOuterReadAhead)`, the
 * driver's global permit budget bounded by its read-ahead window (mirrors
 * `deriveReadAhead` at `branchCount = 1`; see the coupling comment there) —
 * plus one drain of the outer side (`outerReadCost`, already in cost units),
 * the same charge the serial index-NL pays. Only the per-seek latency is
 * divided by the in-flight count; the outer's drain is charged once.
 *
 * NOTE: a `USING` join that takes this path loses its `JoinNode.usingColumns`
 * label — the fan-out has no equivalent field, and the label only ever fed
 * EXPLAIN's `JOIN USING(...)` rendering (`buildJoinAttributes` ignores it, so
 * no attribute layout changes). It renders as a fan-out instead.
 * NOTE: the row estimate changes slightly — `FanOutLookupJoinNode` reports the
 * outer's cardinality for an at-most-one branch (an upper bound for `inner`,
 * exact for `left`) where `JoinNode` used `estimateJoinRows`. Known, not chased.
 */
function tryBatchedIndexNestedLoop(
	join: JoinNode,
	outer: RelationalPlanNode,
	candidate: IndexNestedLoopCandidate | null,
	joinType: 'inner' | 'left',
	preserveAttrs: readonly Attribute[] | undefined,
	outerRows: number,
	outerReadCost: number,
	tuning: OptimizerTuning,
): BatchedIndexNestedLoopCandidate | null {
	if (!candidate || !candidate.atMostOne) return null;
	// Outcome-preserving short-circuit, not a restated gate: at zero per-seek
	// latency the batched price equals the serial one (the only term batching
	// divides is the latency), and a strict `<` after the serial entry can never
	// pick it — so skip building nodes the comparison could not choose. The
	// memory module reports 0, which keeps node construction off the
	// golden-sweep hot path.
	// NOTE: the in-tree store presets (`localDisk`, `browserIdb`) pass this skip,
	// so store tables build the serial node only for `toBatchedOuter`'s 25 ms
	// latency gate to decline it. Cheap per candidate; if it ever shows in
	// planning profiles, short-circuit on the inner's first-row latency against
	// `batchedOuterThresholdMs` here — sourced from that gate, not restated.
	if (candidate.perSeekLatencyMs === 0) return null;
	const inner = candidate.newInner;
	// `condition` is defined — the caller extracted equi pairs from it.
	const branch: FanOutBranchSpec = {
		child: new FilterNode(join.scope, inner, join.condition!),
		mode: joinType === 'left' ? 'atMostOne-left' : 'atMostOne-inner',
		outputAttrs: inner.getAttributes(),
		concurrencySafe: inner.physical.concurrencySafe !== false,
	};
	const serial = new FanOutLookupJoinNode(join.scope, outer, [branch], 1, preserveAttrs, 'serial');
	const batched = toBatchedOuter(serial, tuning.parallel);
	if (!batched) return null;
	const inFlight = Math.min(tuning.parallel.outerBatchConcurrency, tuning.parallel.maxOuterReadAhead);
	const cost = batchedIndexNestedLoopJoinCost(
		outerRows, candidate.rowsPerSeek, latencyCost(candidate.perSeekLatencyMs, tuning), inFlight)
		+ outerReadCost;
	return { node: batched, cost };
}

/**
 * Create a SortNode that sorts a source on the equi-pair columns for this side.
 */
function createSortForEquiPairs(
	source: RelationalPlanNode,
	equiPairs: readonly EquiJoinPair[],
	side: 'left' | 'right',
	scope: import('../../scopes/scope.js').Scope
): RelationalPlanNode {
	const attrs = source.getAttributes();
	const attrIndex = source.getAttributeIndex();
	const sortKeys = equiPairs.map(pair => {
		const attrId = side === 'left' ? pair.leftAttrId : pair.rightAttrId;
		const idx = attrIndex.get(attrId) ?? -1;
		const attr = attrs[idx];
		// Create a ColumnReferenceNode for this attribute
		const colRef = new ColumnReferenceNode(
			scope,
			{ type: 'column', table: '', name: attr.name, schema: '' },
			attr.type,
			attr.id,
			idx
		);
		return {
			expression: colRef as ScalarPlanNode,
			direction: 'asc' as const,
			nulls: undefined
		};
	});
	return new SortNode(scope, source, sortKeys);
}

export function ruleJoinPhysicalSelection(node: PlanNode, context: OptContext): PlanNode | null {
	// Guard: only apply to logical JoinNode, not already-physical nodes
	if (!(node instanceof JoinNode)) return null;

	const joinType = node.joinType;

	// Support INNER, LEFT, SEMI, and ANTI joins
	if (joinType !== 'inner' && joinType !== 'left' && joinType !== 'semi' && joinType !== 'anti') return null;

	// Build attribute ID sets for left and right
	const leftAttrs = node.left.getAttributes();
	const rightAttrs = node.right.getAttributes();
	const leftAttrIds = new Set(leftAttrs.map(a => a.id));
	const rightAttrIds = new Set(rightAttrs.map(a => a.id));

	// Try to extract equi-join pairs from the condition. A USING join has one too —
	// `buildUsingCondition` desugars it at build time — so there is no separate path.
	const extracted: { equiPairs: EquiJoinPair[]; residual: ScalarPlanNode | undefined } | null =
		extractEquiPairs(node.condition, leftAttrIds, rightAttrIds);

	if (!extracted || extracted.equiPairs.length === 0) return null;

	// A side that reads its sibling's columns must keep the nested-loop driver.
	// LATERAL is a parsed, supported join form, so `join lateral (…) on
	// <equality>` reaches this rule with a right side reading left columns —
	// converting it to a hash join raised "No row context found" at runtime.
	// This is also what makes the index-nested-loop rewrite below idempotent:
	// its own output seeks on left-side column references.
	if (readsColumnsOf(node.right, node.left) || readsColumnsOf(node.left, node.right)) {
		log('Declining: a join side reads its sibling\'s columns; nested-loop driver required');
		return null;
	}

	// Cost comparison: nested loop vs hash join vs merge join vs index-nested-loop.
	const tuning = context.tuning;
	const leftRows = sideRows(node.left, tuning);
	const rightRows = sideRows(node.right, tuning);

	// Latency accounting, applied uniformly to every candidate below: a candidate
	// is charged ONE drain of its outer side plus however many drains of its
	// inner side it performs, where a drain (`readMs`) is the side's first-row
	// latency plus the rows it pulls times its per-row latency — 0 for every
	// in-process module. Milliseconds until converted to engine cost units at
	// `tuning.latencyCostPerMs` (`latencyCost`), which happens exactly where a
	// candidate's total is formed. Charged locally here, not inside the shared
	// cost functions, which other callers use latency-free.
	const rightReadMs = readMs(node.right, rightRows, tuning);
	const leftReadCost = latencyCost(readMs(node.left, leftRows, tuning), tuning);
	const rightReadCost = latencyCost(rightReadMs, tuning);

	// Plain nested loop: one drain of the left, and one drain of the right per
	// left row unless the right side is already materialized or the cache rule
	// is about to make it so. Its work is the product of the sides, so a side fed by a
	// recursion is priced for growth here and nowhere else (`nestedLoopSideRows`).
	const nlLeftRows = nestedLoopSideRows(node.left, leftRows, tuning.defaultRowEstimate);
	const nlRightRows = nestedLoopSideRows(node.right, rightRows, tuning.defaultRowEstimate);
	const nlCost = nestedLoopJoinCost(nlLeftRows, nlRightRows)
		+ leftReadCost
		+ latencyCost(nestedLoopInnerLatency(node, context, nlLeftRows, rightReadMs), tuning);

	// Index-nested-loop candidate: the logical JoinNode survives with its right
	// leaf replaced by a per-outer-row correlated IndexSeek. Considered BEFORE
	// the existence early-return below — index-NL keeps the nested-loop emitter
	// (the only one that derives `exists … as` flag bits) and `withChildren`
	// threads `existence` verbatim, so existence joins CAN take this path,
	// unlike hash/merge which drop the appended flag column.
	const indexNL = tryIndexNestedLoop(
		joinType, node.left, node.right, extracted.equiPairs, leftRows, context);

	// Mirrored candidate: seek the LEFT input, drive from the right. Whether a
	// table landed on the left or the right was decided long before anything
	// knew which side had a usable index, so the un-mirrored candidate alone can
	// read a whole table the join had a perfectly good index for. The cost
	// formula is linear in the outer row count, so this is fed `rightRows` —
	// the mirror is only cheap when the NEW outer is the small side.
	const mirroredNL: IndexNestedLoopCandidate | null = mayMirrorIndexNestedLoop(node)
		? tryIndexNestedLoop(
			'inner', node.right, node.left, mirrorEquiPairs(extracted.equiPairs), rightRows, context)
		: null;

	// Each index-nested-loop orientation drains its outer side once; the per-seek
	// charge for its INNER side is already inside `indexNestedLoopJoinCost`
	// (`tryIndexNestedLoop` feeds it the inner's first-row latency plus
	// `rowsPerSeek` of its per-row latency — the RIGHT side's for the un-mirrored
	// candidate and the LEFT side's for the mirror). Absent candidates cost
	// Infinity so they never win a comparison.
	const indexNLCost = indexNL ? indexNL.cost + leftReadCost : Infinity;
	const mirroredNLCost = mirroredNL ? mirroredNL.cost + rightReadCost : Infinity;

	// The logical join's output order — `[...left, ...right]`, right nullable-widened
	// for LEFT. Serves two purposes below: it preserves attribute IDs through every
	// physical rebuild, and it is the order the side-swapping candidates must restore
	// above themselves (OPT-065). It also pins the un-mirrored batched fan-out's
	// layout, which is exactly the fan-out's `[...outer, ...branch]` with
	// `isLeftBranchMode` widening, so attribute identity carries verbatim.
	const preserveAttrs = node.getAttributes().slice() as Attribute[];

	// Rebuild with the seek-bearing inner side, KEEPING the ON condition on the
	// join. It is redundant when the seek is exact, but it is the safety net
	// when the seek over-fetches (a COARSER_SAFE collation cover, a module
	// returning a superset) — and it costs one predicate evaluation per emitted
	// row, not per scanned row. `condition` is defined — equi pairs were
	// extracted from it above.
	const rebuildWithIndexNL = (): PlanNode => {
		log('Selecting index-nested-loop join (cost=%d) for %d outer rows', indexNL!.cost, leftRows);
		return node.withChildren([node.left, indexNL!.newInner, node.condition!]);
	};
	// The mirrored rebuild is a NEW JoinNode with the children exchanged.
	// `withChildren([right, left, cond])` would express the swap (that is how
	// rule-join-greedy-commute rebuilds), but the mirror also forces the join
	// type to `inner` and deliberately drops `existence`, neither of which
	// `withChildren` can do. The ON condition and `usingColumns` carry over verbatim: both refer
	// to attributes by id, and `buildJoinAttributes` concatenates the two
	// sides' Attribute objects as-is (no `preserveAttributeIds` list is passed),
	// so the swap changes the join's attribute ORDER, never an attribute id.
	// Attribute IDs survive the swap, so every id-bound consumer is fine: column
	// references resolve by id at runtime, every positional consumer derives its row
	// descriptor from this node's own `getAttributes()` at emit time, and the
	// nested-loop emitter yields `[...leftRow, ...rightRow]` where "left" is now the
	// old right on both sides of that equation. Attribute POSITIONS do NOT survive,
	// and three consumers bind by position (a bare `select *` whose identity
	// projection was elided, `insert ... select`, set-operation branches) — so the
	// mirrored join is capped with `restoreOutputOrder`, which republishes
	// `preserveAttrs` above it (OPT-065).
	// Still true and unchanged by the cap: `JoinNode.computePhysical` advertises no
	// `ordering`, so no ancestor Sort was elided on the strength of the join's
	// emission order; and the order ROWS come out in for a query without ORDER BY
	// does change, which is permitted (hash join already does it).
	// `existence` is omitted: `mayMirrorIndexNestedLoop` excludes flag joins.
	const rebuildWithMirroredNL = (): PlanNode => {
		log('Selecting mirrored index-nested-loop join (cost=%d) for %d outer rows (sides exchanged)',
			mirroredNL!.cost, rightRows);
		const mirrored = new JoinNode(node.scope, node.right, mirroredNL!.newInner, 'inner',
			node.condition, node.usingColumns);
		return restoreOutputOrder(mirrored, preserveAttrs, node.scope);
	};

	// A join exposing `exists … as` match flags stays the nested-loop JoinNode (the
	// only emitter that derives the flag bit); the physical Bloom/Merge variants do
	// not carry or emit the appended flag column, so converting would drop it. Read
	// half: existence joins forgo hash/merge selection — documented limitation.
	// Index-NL remains available (see above): only plain NL and index-NL compete.
	// (`mirroredNL` is null here — the mirror gate excludes existence joins.)
	if (node.hasExistenceColumns) {
		if (indexNLCost < nlCost) return rebuildWithIndexNL();
		return null;
	}

	// Batched index-nested-loop candidates: each proved-at-most-one orientation
	// re-driven as a one-branch batched fan-out. Only `inner` / `left` — the
	// fan-out node has no semi/anti mode, and existence joins returned above
	// (no existence-flag support either). The mirrored one passes no
	// `preserveAttrs` and lets the node derive `[...right, ...leftRebuilt]`,
	// matching what `rebuildWithMirroredNL` produces — which is why a win on it is
	// capped with `restoreOutputOrder` below, exactly as the serial mirror is.
	// Absent candidates cost Infinity, as above.
	const batchedNL = joinType === 'inner' || joinType === 'left'
		? tryBatchedIndexNestedLoop(
			node, node.left, indexNL, joinType, preserveAttrs, leftRows, leftReadCost, tuning)
		: null;
	const mirroredBatchedNL = tryBatchedIndexNestedLoop(
		node, node.right, mirroredNL, 'inner', undefined, rightRows, rightReadCost, tuning);
	const batchedNLCost = batchedNL ? batchedNL.cost : Infinity;
	const mirroredBatchedNLCost = mirroredBatchedNL ? mirroredBatchedNL.cost : Infinity;

	// Hash join cost: build side is the smaller input
	const buildRows = Math.min(leftRows, rightRows);
	const probeRows = Math.max(leftRows, rightRows);
	const hashCostValue = hashJoinCost(buildRows, probeRows);

	// Merge join is a candidate only when EVERY pair has matched declared
	// collations: merge needs both inputs physically ordered under the key's
	// comparison collation, and the ordering property is collation-blind — a
	// matched declared collation is what makes each input's advertised order
	// equal the merge comparator's order (see EquiJoinPair.collationsMatch).
	// Any mismatched pair ⇒ merge unavailable; hash vs nested-loop compete.
	// (Merging on just the matched subset would be sound but is deliberately
	// not attempted — rare shape, minimal-change tradeoff.)
	const mergeAvailable = extracted.equiPairs.every(p => p.collationsMatch);

	// Merge join cost: depends on whether inputs are already sorted.
	// Try reordering equi-pairs to match the source orderings first.
	let mergeEquiPairs = extracted.equiPairs;
	let leftOrdered = isOrderedOnEquiPairs(node.left, mergeEquiPairs, 'left');
	let rightOrdered = isOrderedOnEquiPairs(node.right, mergeEquiPairs, 'right');
	if ((!leftOrdered || !rightOrdered) && mergeEquiPairs.length > 1) {
		const reordered = reorderEquiPairsForMerge(mergeEquiPairs, node.left, node.right);
		if (reordered) {
			mergeEquiPairs = reordered;
			leftOrdered = true;
			rightOrdered = true;
		}
	}
	const mergeCostValue = mergeAvailable
		? mergeJoinCost(leftRows, rightRows, !leftOrdered, !rightOrdered)
		: Infinity;

	// Hash and merge each drain both sides exactly once (build then probe / merge
	// two streams), so each is charged one drain of each side.
	const hashTotal = hashCostValue + leftReadCost + rightReadCost;
	const mergeTotal = mergeCostValue + leftReadCost + rightReadCost;

	// Pick the cheapest physical join algorithm. Every comparison is a strict
	// `<` in this fixed order, so an exact tie keeps the earlier entry: in
	// particular two un-analyzed sides (both at the no-statistics default) cost
	// the two index-NL orientations identically, and the un-mirrored one wins — a
	// plan must not flip its drive side on a coin toss. Each batched candidate
	// sits directly after its serial counterpart, un-mirrored pair before
	// mirrored pair: a batched candidate is at most as dear as its serial one
	// (the latency term is divided, never grown), so it wins its own orientation
	// whenever it exists and the in-flight count exceeds 1, and a tie between
	// the un-mirrored batched and the mirrored serial keeps the spelled drive
	// side.
	type JoinAlgo = 'nested-loop' | 'hash' | 'merge'
		| 'index-nl' | 'index-nl-batched' | 'index-nl-mirrored' | 'index-nl-mirrored-batched';
	let bestAlgo: JoinAlgo = 'nested-loop';
	let bestCost = nlCost;

	if (hashTotal < bestCost) {
		bestAlgo = 'hash';
		bestCost = hashTotal;
	}
	if (mergeTotal < bestCost) {
		bestAlgo = 'merge';
		bestCost = mergeTotal;
	}
	if (indexNLCost < bestCost) {
		bestAlgo = 'index-nl';
		bestCost = indexNLCost;
	}
	if (batchedNLCost < bestCost) {
		bestAlgo = 'index-nl-batched';
		bestCost = batchedNLCost;
	}
	if (mirroredNLCost < bestCost) {
		bestAlgo = 'index-nl-mirrored';
		bestCost = mirroredNLCost;
	}
	if (mirroredBatchedNLCost < bestCost) {
		bestAlgo = 'index-nl-mirrored-batched';
		bestCost = mirroredBatchedNLCost;
	}

	// `%d` not `%.2f`: `debug` has no precision formatter and passes the token through verbatim.
	const COSTS = 'nl=%d, hash=%d, merge=%d, index-nl=%d, index-nl-batched=%d, index-nl-mirrored=%d, index-nl-mirrored-batched=%d';
	const costArgs = [nlCost, hashTotal, mergeTotal, indexNLCost, batchedNLCost, mirroredNLCost, mirroredBatchedNLCost];

	if (bestAlgo === 'nested-loop') {
		log(`Nested loop cheapest (${COSTS}) for %d x %d rows`, ...costArgs, leftRows, rightRows);
		return null;
	}

	if (bestAlgo === 'index-nl') {
		return rebuildWithIndexNL();
	}
	if (bestAlgo === 'index-nl-mirrored') {
		return rebuildWithMirroredNL();
	}
	// The batched node is already built — price and plan came from the same
	// construction — so a win returns it verbatim.
	if (bestAlgo === 'index-nl-batched') {
		log(`Selecting batched index-nested-loop join (${COSTS}) for %d outer rows`, ...costArgs, leftRows);
		return batchedNL!.node;
	}
	if (bestAlgo === 'index-nl-mirrored-batched') {
		log(`Selecting mirrored batched index-nested-loop join (${COSTS}) for %d outer rows (sides exchanged)`,
			...costArgs, rightRows);
		return restoreOutputOrder(mirroredBatchedNL!.node, preserveAttrs, node.scope);
	}

	log(`Selecting %s join (${COSTS}) for %d x %d rows`, bestAlgo, ...costArgs, leftRows, rightRows);

	if (bestAlgo === 'merge') {
		// Build merge join, inserting SortNodes if needed
		let leftSource: RelationalPlanNode = node.left;
		let rightSource: RelationalPlanNode = node.right;

		if (!leftOrdered) {
			leftSource = createSortForEquiPairs(node.left, mergeEquiPairs, 'left', node.scope);
			log('Inserted left sort for merge join');
		}
		if (!rightOrdered) {
			rightSource = createSortForEquiPairs(node.right, mergeEquiPairs, 'right', node.scope);
			log('Inserted right sort for merge join');
		}

		// NOTE: merge takes `preserveAttrs` unpermuted because it never swaps its
		// sides — the sort wrappers preserve each child's attribute order, so
		// logical-left-then-right IS the emitted layout here. If merge ever grows a
		// side swap, it needs the same permutation the hash path does below.
		return new MergeJoinNode(
			node.scope,
			leftSource,
			rightSource,
			joinType,
			mergeEquiPairs,
			extracted.residual,
			preserveAttrs
		);
	}

	// Hash join path
	// Determine build and probe sides: build=smaller, probe=larger
	// For LEFT JOIN, the left side MUST remain the probe side to preserve
	// null-padding semantics (all left rows must appear in output).
	let probeSource = node.left;
	let buildSource = node.right;
	let equiPairs = extracted.equiPairs;
	let hashAttrs = preserveAttrs;

	// For INNER join, swap sides if left is smaller (becomes build side).
	// For LEFT/SEMI/ANTI, left must remain probe to preserve semantics.
	// Refuse to swap when either side carries a write — flipping build/probe
	// reorders the user-visible execution order of side-effect subtrees.
	if (joinType === 'inner' && leftRows < rightRows
		&& !PlanNodeCharacteristics.subtreeHasSideEffects(node.left)
		&& !PlanNodeCharacteristics.subtreeHasSideEffects(node.right)) {
		// Swap: left becomes build, right becomes probe
		probeSource = node.right;
		buildSource = node.left;
		equiPairs = mirrorEquiPairs(extracted.equiPairs);
		// INVARIANT: a physical join's advertised attribute order IS its emitted
		// row layout. `emitBloomJoin` yields `[...leftRow, ...rightRow]` — that is,
		// probe-then-build — and `getType()`, `combineJoinKeys` and
		// `computePhysical`'s `leftAttrs.length` FD shift all describe the row the
		// same way. So the preserved attributes must be permuted with the sides:
		// same attribute IDs (which is all `preserveAttributeIds` guarantees —
		// id stability, not position stability), new order. Skipping this makes
		// any positional consumer that maps attribute id → column index through
		// `getAttributes()` (e.g. `emitHashAggregate`'s scan row descriptor) read
		// the wrong slot and silently return wrong values.
		// The slice assumes `preserveAttrs` is exactly left++right, which the
		// `joinType === 'inner'` test here and the `hasExistenceColumns` return
		// above together guarantee — an existence join appends flag attributes
		// after both sides and would need them left in place.
		hashAttrs = [
			...preserveAttrs.slice(leftAttrs.length),
			...preserveAttrs.slice(0, leftAttrs.length),
		];
	}

	// `hashAttrs` is the join's EMITTED layout and must stay permuted (see the
	// INVARIANT above). The written column order is restored ABOVE the physical node
	// instead, against `preserveAttrs` — unpermuted — so positional consumers see the
	// logical order (OPT-065). `restoreOutputOrder` is a no-op when no swap happened.
	// NOTE: when it is NOT a no-op, this rule returns a Project rather than a HashJoin,
	// so `eager-prefetch-probe` — registered later in this same PostOptimization pass and
	// anchored on `HashJoin` — never sees the swapped join and its probe side goes
	// unwrapped. Inert locally (that rule needs a declared network-scale first-row
	// latency), so it is left as is; if a remote module ever shows a swapped hash join
	// reading its probe without prefetch, this is the cause. See the NOTE on
	// `restoreOutputOrder` for the general shape of the hazard.
	const hashJoin = new BloomJoinNode(
		node.scope,
		probeSource,
		buildSource,
		joinType,
		equiPairs,
		extracted.residual,
		hashAttrs
	);
	return restoreOutputOrder(hashJoin, preserveAttrs, node.scope);
}
