/**
 * Rule: Monotonic Merge Join
 *
 * Required Characteristics:
 * - Node must be a logical JoinNode (not already physical)
 * - Both inputs advertise `MonotonicOn` on (at least) one of the equi-pair
 *   attributes, with matching direction (ASC for v1, since the merge-join
 *   emitter assumes ASC ordering).
 * - Neither input reads the other's columns (a merge join drains each side
 *   independently, so such a side must keep the nested-loop driver).
 *
 * Why this rule exists alongside `rule-join-physical-selection`:
 * The existing rule chooses merge-join when both sources' `physical.ordering`
 * matches the equi-pair attribute order positionally. That misses the canonical
 * case where a merge-join's *output* declares `monotonicOn = [l.X, r.X]` but
 * `ordering` reflects only the left side — a parent join on `r.X` then sees
 * the right ordering implicitly through `monotonicOn` but not through
 * `ordering[0]`. This rule looks the equi-pair attrs up directly in
 * `monotonicOn`, recognising those (and other future MonotonicOn-propagating
 * paths) without sorting.
 *
 * Out of scope (TODO):
 * - Composite monotonic-on prefixes (multi-key streaming merge keyed on
 *   `(X, Y)` when both sides are jointly monotonic on the prefix).
 * - Right and full outer joins — emitter doesn't support them today.
 * - Recognising `monotonicOn(asc)` vs `monotonicOn(desc)` by reversing one
 *   side via Sort. That defeats this rule's premise (the rule's whole point is
 *   that no sort is needed because both sides are already monotonic).
 */

import { createLogger } from '../../../common/logger.js';
import type { PlanNode, ScalarPlanNode, Attribute } from '../../nodes/plan-node.js';
import type { OptContext } from '../../framework/context.js';
import { JoinNode } from '../../nodes/join-node.js';
import { MergeJoinNode } from '../../nodes/merge-join-node.js';
import type { EquiJoinPair } from '../../nodes/join-utils.js';
import { nestedLoopJoinCost, hashJoinCost, mergeJoinCost } from '../../cost/index.js';
import { PlanNodeCharacteristics } from '../../framework/characteristics.js';
import { extractEquiPairs, combineResidual, isMergeReadyOnAllPairs } from './equi-pair-extractor.js';
import { readsColumnsOf } from '../../cache/correlation-detector.js';
import { nestedLoopSideRows, relativeRows } from '../../util/relative-rows.js';
import { tryIndexNestedLoop, mirrorEquiPairs, mayMirrorIndexNestedLoop } from './index-nested-loop.js';

const log = createLogger('optimizer:rule:monotonic-merge-join');

export function ruleMonotonicMergeJoin(node: PlanNode, context: OptContext): PlanNode | null {
	if (!(node instanceof JoinNode)) return null;

	// Existence-flag joins must stay the nested-loop JoinNode (see
	// rule-join-physical-selection): the MergeJoin variant would drop the flag.
	if (node.hasExistenceColumns) return null;

	const joinType = node.joinType;
	if (joinType !== 'inner' && joinType !== 'left' && joinType !== 'semi' && joinType !== 'anti') return null;

	const leftAttrs = node.left.getAttributes();
	const rightAttrs = node.right.getAttributes();
	const leftAttrIds = new Set(leftAttrs.map(a => a.id));
	const rightAttrIds = new Set(rightAttrs.map(a => a.id));

	// A USING join carries a desugared condition (see `buildUsingCondition`), so the
	// one extractor covers both spellings.
	const extracted = extractEquiPairs(node.condition, leftAttrIds, rightAttrIds);
	if (!extracted || extracted.equiPairs.length === 0) return null;

	// Same hazard `rule-join-physical-selection` guards: a merge join drains each
	// side independently, so a side reading its SIBLING's columns (a `JOIN
	// LATERAL` subtree, an index-nested-loop's correlated seek) would resolve
	// against no row. Defensive here — no SQL shape was found that both reads a
	// sibling's columns and advertises `monotonicOn` on the join key, so this
	// gate is untested — but the emitter contract is identical, so declining
	// costs at most one unreachable optimization.
	if (readsColumnsOf(node.right, node.left) || readsColumnsOf(node.left, node.right)) {
		log('Declining: a join side reads its sibling\'s columns; nested-loop driver required');
		return null;
	}

	// Defer to `rule-join-physical-selection` whenever both sides' physical
	// ordering already covers ALL equi-pairs in merge-ready order. The
	// ordering-based path produces a multi-key merge join with full
	// unique-key propagation; demoting pairs to residual here would lose that
	// propagation. Our rule is meant to *extend* recognition, not regress it.
	// Defer only when that rule can actually take merge: it requires EVERY
	// pair `collationsMatch` (see EquiJoinPair.collationsMatch) — with any
	// mismatched pair it never merges, so there is nothing to defer to.
	if (extracted.equiPairs.every(p => p.collationsMatch)
		&& isMergeReadyOnAllPairs(node.left, node.right, extracted.equiPairs)) return null;

	const leftMon = PlanNodeCharacteristics.getMonotonicOn(node.left);
	const rightMon = PlanNodeCharacteristics.getMonotonicOn(node.right);
	if (leftMon.length === 0 || rightMon.length === 0) return null;

	// Find equi-pairs where BOTH sides are MonotonicOn on their respective
	// attrId with matching direction. v1 requires ASC because the merge-join
	// emitter assumes ASC; DESC-DESC streaming would need a reversed compareKeys.
	// The driving merge key must have matched declared collations: each side's
	// monotonicOn (like `ordering`) is implicitly under its OWN declared
	// collation, and the merge comparator resolves the pair's collation — only
	// a matched pair makes those the same order (see EquiJoinPair.collationsMatch).
	const matchedIndices: number[] = [];
	for (let i = 0; i < extracted.equiPairs.length; i++) {
		const pair = extracted.equiPairs[i];
		if (!pair.collationsMatch) continue;
		const l = leftMon.find(m => m.attrId === pair.leftAttrId && m.direction === 'asc');
		if (!l) continue;
		const r = rightMon.find(m => m.attrId === pair.rightAttrId && m.direction === 'asc');
		if (!r) continue;
		matchedIndices.push(i);
	}
	if (matchedIndices.length === 0) return null;

	// v1: pick a single driving equi-pair. Other equi-pairs (matched or not)
	// must be evaluated as residual conjuncts — the merge-join emitter assumes
	// the right side is sorted lexicographically across ALL listed equi-pair
	// columns, which we cannot guarantee for non-driving keys.
	// TODO: composite monotonic-on prefixes — recognise when both sides are
	// jointly MonotonicOn on a multi-key prefix and use multiple driving keys.
	const drivingIndex = matchedIndices[0];
	const driving: EquiJoinPair[] = [extracted.equiPairs[drivingIndex]];

	// Residualize the rest. For pairs that originated from a real `=` BinaryOpNode
	// (ON-condition path), reuse the original node. For USING-derived pairs,
	// `equiPairNodes[i]` is undefined — bail out and let the existing
	// ordering-based rule handle USING-with-multiple-pairs.
	const extras: ScalarPlanNode[] = [];
	for (let i = 0; i < extracted.equiPairs.length; i++) {
		if (i === drivingIndex) continue;
		const orig = extracted.equiPairNodes[i];
		if (!orig) return null;
		extras.push(orig);
	}
	const residual = combineResidual(extracted.residual, extras);

	// Cost gate: even with the precondition met, hash, nested-loop or a
	// per-outer-row seek into an indexed inner may win. Don't regress those.
	// Sides are priced the way `rule-join-physical-selection` prices them
	// (`relativeRows`), so an unknown side reads the same default in both rules.
	const unknownLeafRows = context.tuning.defaultRowEstimate;
	const leftRows = relativeRows(node.left, unknownLeafRows);
	const rightRows = relativeRows(node.right, unknownLeafRows);
	const mergeC = mergeJoinCost(leftRows, rightRows, false, false);
	const hashC = hashJoinCost(Math.min(leftRows, rightRows), Math.max(leftRows, rightRows));
	const nlC = nestedLoopJoinCost(
		nestedLoopSideRows(node.left, leftRows, unknownLeafRows),
		nestedLoopSideRows(node.right, rightRows, unknownLeafRows));

	// Hash and plain nested loop price from row counts alone, so they are
	// settled before the index-nested-loop rivals, each of which costs the
	// inner module an access-plan probe (see the tripwire in
	// `index-nested-loop.ts`'s module header). Same verdict either way — this
	// is a short-circuit, not a separate gate.
	if (Math.min(hashC, nlC) < mergeC) {
		log('Skipping monotonic-merge: cheaper alternative exists (merge=%d, hash=%d, nl=%d; index-nl not priced)',
			mergeC, hashC, nlC);
		return null;
	}

	// Index-nested-loop rivals, in both orientations — built with exactly the
	// arguments `rule-join-physical-selection` passes (all extracted pairs, not
	// the single driving one), so each candidate priced here is the one that
	// rule will build after we decline to it.
	const indexNL = tryIndexNestedLoop(
		joinType, node.left, node.right, extracted.equiPairs, leftRows, context);
	const mirroredNL = mayMirrorIndexNestedLoop(node)
		? tryIndexNestedLoop(
			'inner', node.right, node.left, mirrorEquiPairs(extracted.equiPairs), rightRows, context)
		: null;
	const indexNLC = indexNL ? indexNL.cost : Infinity;
	const mirroredNLC = mirroredNL ? mirroredNL.cost : Infinity;

	// Declining rather than building the seek here is deliberate, and is what
	// this gate already does for hash and nested loop: `rule-join-physical-selection`
	// offers four index-NL variants (two orientations x serial/batched), builds
	// the node, and keeps the price and the plan derived from one construction.
	// Restating any of that here would be a second cost model for the same decision.
	//
	// Comparing BARE candidate costs against `mergeC` is sound even though that
	// rule compares drain-charged totals. There it is
	// `indexNLCost = cand.cost + leftReadCost` against
	// `mergeTotal = mergeC + leftReadCost + rightReadCost` (and the mirror with
	// the sides exchanged), so our `cand.cost < mergeC` differs from the full
	// comparison by exactly the other side's drain charge, which is >= 0 and only
	// ever makes merge dearer. Declining on the bare comparison therefore
	// declines a strict subset of what the full comparison would, and needs no
	// latency helper exported from that rule.
	//
	// NOTE: that derivation covers the hash and index-NL arms only, and two
	// coarsenesses remain — each a missed optimization, never a wrong row.
	// (a) The plain-nested-loop arm, which pre-dates these rivals, is charged
	// `nestedLoopInnerLatency` over there — up to one inner drain per OUTER row
	// — where `nlC` here is charged nothing, so on a latency-declaring module
	// this gate can decline a streaming merge the full comparison would have
	// kept. (b) The two BATCHED index-NL variants are not priced here at all;
	// being never dearer than their serial counterparts they err the other way
	// (merge kept where that rule would batch), and no shipped module yields one
	// today — `tryBatchedIndexNestedLoop` skips a zero per-seek latency and
	// `toBatchedOuter` declines below 25 ms. Revisit either if a store-backed
	// join shows up here as a plan regression.
	if (Math.min(indexNLC, mirroredNLC) < mergeC) {
		log('Skipping monotonic-merge: cheaper per-outer-row seek exists (merge=%d, hash=%d, nl=%d, index-nl=%d, index-nl-mirrored=%d)',
			mergeC, hashC, nlC, indexNLC, mirroredNLC);
		return null;
	}

	log('Selecting monotonic merge-join on equi-pair %d=%d (merge=%d, hash=%d, nl=%d, index-nl=%d, index-nl-mirrored=%d)',
		driving[0].leftAttrId, driving[0].rightAttrId, mergeC, hashC, nlC, indexNLC, mirroredNLC);

	return new MergeJoinNode(
		node.scope,
		node.left,
		node.right,
		joinType,
		driving,
		residual,
		node.getAttributes().slice() as Attribute[],
	);
}
