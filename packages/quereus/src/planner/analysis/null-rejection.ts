/**
 * Which columns a predicate proves non-NULL in every row it keeps.
 *
 * One recognizer, read by every planner site that needs the answer: `FilterNode`
 * narrows the announced type of each column it proves non-NULL, and guard discharge
 * (`buildPredicateFacts` in `planner/util/fd-utils.ts`) records the same columns as
 * `isNotNullCols`. `checkSatisfiability` (`sat-checker.ts`) asks it whether a filter leaves
 * a NULL possible in a column whose CHECK bounds exclude every other value; the
 * comparisons with a literal that it reads itself reject NULL as well.
 *
 * Backlog tickets that widen the set of recognized predicates
 * (`feat-filter-narrows-on-null-rejecting-comparisons`) or consume it
 * (`feat-outer-join-to-inner-on-null-rejecting-filter`) extend this module rather
 * than adding their own definition. The counterpart for constraints pushed to a
 * module is `NULL_EXCLUDING_OPS` in `vtab/best-access-plan.ts`.
 *
 * Conservative by construction: omitting an id costs a narrowing (a column announced
 * nullable that never holds NULL), while including a wrong one announces NOT NULL
 * over a column a row can violate. When in doubt, a shape is not recognized.
 */

import type { SqlValue } from '../../common/types.js';
import type { ScalarPlanNode } from '../nodes/plan-node.js';
import { ColumnReferenceNode } from '../nodes/reference.js';
import { BinaryOpNode, CastNode, CollateNode, LiteralNode, UnaryOpNode } from '../nodes/scalar.js';
import { castConverter } from '../../types/cast-semantics.js';
import { literalValue } from './predicate-shape.js';
import { splitConjuncts } from './predicate-conjuncts.js';

/**
 * The plan-time value of a literal under any number of `CAST` and `COLLATE` wrappers, or
 * `undefined` when `n` is not one. Each cast is applied as `emitCast` applies it, so this is
 * the value the runtime compares whether or not constant folding has run. SQL `NULL` is
 * returned as `null`.
 */
export function literalSqlValueOf(n: ScalarPlanNode): SqlValue | undefined {
	if (n instanceof CollateNode) return literalSqlValueOf(n.operand);
	if (n instanceof CastNode) {
		const operand = literalSqlValueOf(n.operand);
		return operand === undefined ? undefined : castConverter(n.getType().logicalType, n.synthetic)(operand);
	}
	return n instanceof LiteralNode ? literalValue(n.expression) : undefined;
}

/**
 * The attribute id of the bare column a single conjunct proves non-NULL in every row
 * where the conjunct is TRUE, or `undefined`. Recognized shapes:
 *
 *  - `col IS NOT NULL`
 *  - `col IS NOT NULL` spelled as the binary `IS NOT` with a literal NULL on the right
 *  - `NOT (col IS NULL)`
 *  - `NOT col` — a NULL `col` makes the conjunct NULL, so the row is rejected
 */
export function nonNullAttributeOf(conjunct: ScalarPlanNode): number | undefined {
	if (conjunct instanceof UnaryOpNode) {
		const op = conjunct.expression.operator;
		if (op === 'IS NOT NULL') return bareColumnAttribute(conjunct.operand);
		if (op === 'NOT') return notOperandNonNullAttribute(conjunct.operand);
		return undefined;
	}
	if (conjunct instanceof BinaryOpNode && conjunct.expression.operator === 'IS NOT') {
		if (literalSqlValueOf(conjunct.right) !== null) return undefined;
		return bareColumnAttribute(conjunct.left);
	}
	return undefined;
}

/**
 * The attribute ids every row satisfying `predicate` holds non-NULL. Walks the
 * top-level `AND` chain only — a disjunct, a negated conjunction, a `CASE` arm or a
 * subquery proves nothing about every kept row.
 */
export function nonNullAttributesUnder(predicate: ScalarPlanNode): ReadonlySet<number> {
	const ids = new Set<number>();
	for (const conjunct of splitConjuncts(predicate)) {
		const id = nonNullAttributeOf(conjunct);
		if (id !== undefined) ids.add(id);
	}
	return ids;
}

function bareColumnAttribute(n: ScalarPlanNode): number | undefined {
	return n instanceof ColumnReferenceNode ? n.attributeId : undefined;
}

/** `NOT col` and `NOT (col IS NULL)` — the operand of the `NOT`. */
function notOperandNonNullAttribute(operand: ScalarPlanNode): number | undefined {
	if (operand instanceof UnaryOpNode && operand.expression.operator === 'IS NULL') {
		return bareColumnAttribute(operand.operand);
	}
	return bareColumnAttribute(operand);
}
