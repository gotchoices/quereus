/**
 * Type-driven scalar simplification, applied by the constant-folding pass (Pass 0) to
 * every node it rebuilds, children first, so that a join condition reaches the
 * equi-pair extraction of later passes already simplified.
 *
 * Constant folding (`const-pass.ts`) evaluates functional sub-trees with the runtime.
 * The rewrites here cover what that cannot reach, because their operand is a column or
 * other non-constant expression:
 *
 *  - `x is null` → false and `x is not null` → true when `x`'s type is not nullable.
 *    The type is the planner's verified reading: a table column is non-nullable only
 *    when `columnNeverNullOnRead` holds, the padded side of an outer join is nullable,
 *    and a filter narrows only what it proves (docs/types-inference.md § Declared and
 *    verified nullability). The fold is exactly as sound as that type.
 *  - Boolean identities with a plan-time literal operand, sound in three-valued logic:
 *    `p and false` → false, `p or true` → true (the literal decides whatever `p` is,
 *    NULL included), and `p and true` → `p`, `p or false` → `p`.
 *  - A filter whose predicate is a literal true is replaced by its source.
 *
 * Together these turn the NULL-safe key equality `l = r or (l is null and r is null)`
 * into the plain `l = r` whenever either key is verified NOT NULL.
 */

import type { PlanNode, ScalarPlanNode } from '../nodes/plan-node.js';
import { BinaryOpNode, LiteralNode, UnaryOpNode } from '../nodes/scalar.js';
import { FilterNode } from '../nodes/filter.js';
import { PlanNodeCharacteristics } from '../framework/characteristics.js';
import { withNullability } from '../../common/datatype.js';
import { PhysicalType } from '../../types/logical-type.js';
import { isTruthy } from '../../util/comparison.js';
import { planTimeLiteralValue } from './predicate-shape.js';

/**
 * `node` simplified by one rewrite at its root, or `node` itself. Its children must
 * already be simplified. A filter whose predicate is a literal true (often what these
 * rewrites leave of `where x is not null`) is replaced by its source: otherwise it would
 * cost a predicate evaluation per row, and sit between a scan and the operators that
 * read the scan's order.
 *
 * NOTE: a literal these rewrites produce beneath an operator other than AND/OR (`not
 * (k is null)` → `NOT false`, a CASE arm, a comparison) is not folded again, because
 * border detection ran before them; it is evaluated per row. If such residue ever shows
 * up in a hot plan, re-run constant evaluation over a rewritten subtree.
 */
export function simplifyNode(node: PlanNode): PlanNode {
	if (node instanceof UnaryOpNode) return foldNullTest(node) ?? node;
	if (node instanceof BinaryOpNode) return foldBooleanIdentity(node) ?? node;
	if (node instanceof FilterNode && literalTruth(node.predicate) === true) return node.source;
	return node;
}

function foldNullTest(node: UnaryOpNode): LiteralNode | undefined {
	const op = node.expression.operator;
	if (op !== 'IS NULL' && op !== 'IS NOT NULL') return undefined;
	if (node.operand.getType().nullable || !droppable(node.operand)) return undefined;
	return booleanLiteral(node, op === 'IS NOT NULL');
}

function foldBooleanIdentity(node: BinaryOpNode): ScalarPlanNode | undefined {
	const op = node.expression.operator.toUpperCase();
	if (op !== 'AND' && op !== 'OR') return undefined;
	return foldAgainstLiteral(node, op, node.left, node.right)
		?? foldAgainstLiteral(node, op, node.right, node.left);
}

/**
 * The fold of `other <op> literal` (either operand order) when `literal` holds a
 * non-NULL plan-time value. A NULL literal is no identity element: `NULL and p` is
 * false or NULL depending on `p`.
 */
function foldAgainstLiteral(
	node: BinaryOpNode,
	op: 'AND' | 'OR',
	literal: ScalarPlanNode,
	other: ScalarPlanNode,
): ScalarPlanNode | undefined {
	const truth = literalTruth(literal);
	if (truth === undefined) return undefined;
	const deciding = op === 'OR';
	if (truth === deciding) {
		return droppable(other) ? booleanLiteral(node, deciding) : undefined;
	}
	// AND/OR yield a boolean, so `other` may stand in for the node only when it does too:
	// `5 or false` is true, not 5.
	return other.getType().logicalType.physicalType === PhysicalType.BOOLEAN ? other : undefined;
}

/** The SQL truth of a literal holding a non-NULL plan-time value, else `undefined`. */
function literalTruth(node: ScalarPlanNode): boolean | undefined {
	const value = planTimeLiteralValue(node);
	return value === undefined || value === null ? undefined : isTruthy(value);
}

/**
 * Whether a rewrite may stop evaluating `node`. A write inside it (a mutating subquery)
 * must still run. A runtime error it would raise is dropped with it, as SQL leaves
 * evaluation order to the engine.
 */
function droppable(node: ScalarPlanNode): boolean {
	return !PlanNodeCharacteristics.subtreeHasSideEffects(node);
}

function booleanLiteral(replaced: ScalarPlanNode, value: boolean): LiteralNode {
	return new LiteralNode(
		replaced.scope,
		{ type: 'literal', value },
		withNullability(replaced.getType(), { nullable: false }),
	);
}
