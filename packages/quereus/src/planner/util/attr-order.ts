/**
 * Output-order restoration for rewrites that permute a relation's columns.
 *
 * A rewrite is free to re-mint a node's output *positions* as long as it keeps the
 * attribute IDs (OPT-012). Attribute identity is what every `ColumnReferenceNode`
 * binds through, so an id-preserving permutation still returns the right values —
 * but three consumers bind by POSITION and read the wrong column when the order
 * moves:
 *
 *   - the statement's result columns whenever no `ProjectNode` sits above the
 *     rewritten node (`isIdentityProjection` elides the select-list projection for
 *     a bare `select *`, so the rewritten relation IS the output relation),
 *   - `insert ... select`, whose source columns map onto target columns positionally,
 *   - set operations, whose branches align positionally.
 *
 * So a permuting rewrite caps itself with `restoreOutputOrder`, which republishes
 * the original attribute order above the new node.
 */

import type { PlanNode, RelationalPlanNode, ScalarPlanNode, Attribute } from '../nodes/plan-node.js';
import { ProjectNode } from '../nodes/project-node.js';
import { ColumnReferenceNode } from '../nodes/reference.js';
import { quereusError } from '../../common/errors.js';
import { StatusCode } from '../../common/types.js';
import type { Scope } from '../scopes/scope.js';
import type * as AST from '../../parser/ast.js';

/**
 * Re-emit `rewritten`'s columns in `originalAttrs` order when the rewrite permuted
 * them, otherwise hand it back bare.
 *
 * `rewritten.getAttributes()` is authoritative for the new positions — callers pass
 * only the order they must restore.
 *
 * NOTE: a permuting rewrite therefore costs one extra row copy per emitted row. The
 * cheaper alternatives were weighed and rejected:
 *   - *Pin the order at the positional-consumer boundaries instead* (stop eliding the
 *     identity projection for an unstably-ordered `select *`, and bind `insert ... select`
 *     and the set operations by attribute id): touches three subsystems rather than one,
 *     and "provably stable source order" is not a property the tree carries — so the
 *     elision would have to be abandoned for every `select *`, paying the row copy on
 *     non-join queries too.
 *   - *Give the permuting nodes an explicit output permutation*: `computePhysical`,
 *     `getType`, `combineJoinKeys`, the FD/key shift and the equi-pair index arithmetic
 *     all assume output index equals left-then-right.
 * If the row-copy overhead ever shows up in a profile, collapse a permutation-only
 * Project over Project; the collapse needs no index rebinding because column references
 * resolve by attribute id at runtime (see runtime/emit/column-reference.ts).
 *
 * NOTE: the cap changes which rules a permuting rewrite's output is offered, because
 * `applyPassRules` dispatches on `nodeType` and neither traversal re-offers rules to a
 * rewrite's own children. Two consequences, both per-pass:
 *   - Rules registered LATER in the same pass that anchor on the rewritten node's type no
 *     longer see it. In the bottom-up PostOptimization pass this costs a swapped hash join
 *     its `eager-prefetch-probe` wrap (anchored on `HashJoin`); `key-set-seek` is semi-only
 *     and the two nested-loop cache rules decline a mirrored join's correlated right side,
 *     so those three are unaffected today. The Structural pass is top-down, so its commute
 *     cap's child IS re-visited and loses nothing. Mirrors the same hazard already recorded
 *     on `key-set-seek` in planner/optimizer.ts. If a high-latency remote module shows a
 *     swapped hash join reading its probe side without prefetch, that is this.
 *   - The cap IS a `Project` over the rewritten node, so Project-anchored rules in the same
 *     pass now match a shape they could not reach before (for a bare `select *` there was
 *     no Project above the join at all) — `fanout-lookup-join`, `join-elimination` and the
 *     materialized-view rewrite among them. All three rebuild the anchor Project over their
 *     replacement, so the restoration survives; checked, not merely assumed.
 */
export function restoreOutputOrder(
	rewritten: RelationalPlanNode,
	originalAttrs: readonly Attribute[],
	scope: Scope,
): PlanNode {
	const newAttrs = rewritten.getAttributes();
	if (newAttrs.length === originalAttrs.length
		&& newAttrs.every((a, i) => a.id === originalAttrs[i].id)) {
		return rewritten;
	}

	const newIndexById = new Map(newAttrs.map((a, i) => [a.id, i]));
	const projections = originalAttrs.map(attr => {
		const newIndex = newIndexById.get(attr.id);
		// A missing id means the rewrite changed the attribute SET, not just its order
		// — the caller handed back a different relation than the one it claims to be
		// reordering. Producing an `undefined` column index here would emit silently
		// wrong values, so fail where the mistake is.
		if (newIndex === undefined) {
			quereusError(
				`restoreOutputOrder: attribute ${attr.id} (${attr.name}) is absent from the rewritten node`,
				StatusCode.INTERNAL,
			);
		}
		return {
			node: new ColumnReferenceNode(
				scope,
				{ type: 'column', name: attr.name } satisfies AST.ColumnExpr,
				attr.type,
				attr.id,
				newIndex,
			) as ScalarPlanNode,
			alias: attr.name,
			attributeId: attr.id,
		};
	});

	// `preserveInputColumns: true` is inert while `predefinedAttributes` is supplied,
	// but it describes what this node does — every projection is a bare column
	// reference republishing its source attribute id — so it stays correct if a later
	// rebuild ever drops the predefined attributes (`false` would mint fresh ids).
	return new ProjectNode(scope, rewritten, projections, undefined, originalAttrs.slice(), true);
}
