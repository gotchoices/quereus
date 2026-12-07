/**
 * Re-point a scalar expression's column references from one relation's
 * attributes onto another's — the rewrite a predicate needs when a rule moves
 * it below a node that renames its input's columns (an aggregate's GROUP BY
 * outputs → source columns; a set operation's output columns → its right
 * operand's columns).
 */

import type { Attribute, PlanNode, ScalarPlanNode } from '../nodes/plan-node.js';
import { isRelationalNode } from '../nodes/plan-node.js';
import { ColumnReferenceNode } from '../nodes/reference.js';

/** Where a remapped reference points: the target attribute and its column index in the target row. */
export interface ColumnRefTarget {
	readonly attr: Attribute;
	readonly columnIndex: number;
}

/**
 * Rebuild `expr` with every `ColumnReferenceNode` whose attribute id is a key
 * of `map` replaced by a reference to the mapped attribute (its id, its type,
 * the mapped column index). References to unmapped ids are left untouched, and
 * unchanged subtrees are returned by identity.
 *
 * Relational children (sub-query bodies) are NOT descended: a reference inside
 * one keeps its original id. Callers must keep any expression with a relational
 * descendant that reads a mapped id out of the rewrite.
 */
export function remapColumnRefs(expr: ScalarPlanNode, map: ReadonlyMap<number, ColumnRefTarget>): ScalarPlanNode {
	if (expr instanceof ColumnReferenceNode) {
		const target = map.get(expr.attributeId);
		if (target === undefined) return expr;
		return new ColumnReferenceNode(expr.scope, expr.expression, target.attr.type, target.attr.id, target.columnIndex);
	}
	const children = expr.getChildren();
	if (children.length === 0) return expr;
	const newChildren: PlanNode[] = [];
	let changed = false;
	for (const c of children) {
		if (isRelationalNode(c)) {
			newChildren.push(c);
			continue;
		}
		const replaced = remapColumnRefs(c as ScalarPlanNode, map);
		newChildren.push(replaced);
		if (replaced !== c) changed = true;
	}
	if (!changed) return expr;
	return expr.withChildren(newChildren) as ScalarPlanNode;
}
