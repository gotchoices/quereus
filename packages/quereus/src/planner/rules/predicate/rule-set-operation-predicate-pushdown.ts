/**
 * Rule: Set-Operation Predicate Pushdown
 *
 * For a `FilterNode(predicate, SetOperationNode)`, each admissible conjunct of
 * `predicate` is MOVED into BOTH operands (a `FilterNode` around `setOp.left`
 * and `setOp.right`); the rest stays in a residual Filter above the rebuilt set
 * operation. `rule-predicate-pushdown` then carries each operand's Filter
 * further down that arm (Alias / Project / Retrieve), and a nested chain
 * (`A union all (B union all C)`) is split again when the top-down pass visits
 * the Filter left on the inner set operation.
 *
 * Attribute mapping. A set operation's data output attributes are its LEFT
 * operand's attribute ids verbatim (`SetOperationNode.buildAttributes`), so the
 * left operand takes the conjunct unchanged, and the right operand takes it with
 * every reference to data column `k` re-pointed at `right.getAttributes()[k]`.
 * Ids that are not data outputs (an outer column, in a correlated body) are left
 * alone — they resolve from the outer row below the set operation as above it.
 *
 * Why selection commutes with each operator — filtering every operand by `P`
 * gives the same rows as filtering the result by `P`:
 *  - `union all` concatenates its operands, so it always holds.
 *  - `union` / `intersect` / `except` de-duplicate under the set comparator
 *    (resolved collation + semantic ordering per data column, see
 *    `emitSetOperation`) and keep ONE representative of each group of rows it
 *    calls equal. That holds only when `P` gives every member of such a group the
 *    same answer, which is what the dedup gate below enforces: with a NOCASE
 *    column holding 'ABC' on the left and 'abc' on the right, `union` above keeps
 *    'ABC' and `where x collate binary = 'abc'` then returns nothing, while pushed
 *    into both arms it returns 'abc'.
 *
 * Per-conjunct admission — a conjunct stays above when:
 *  - it reads no data column of the set operation (nothing to gain; keeps the
 *    rule from firing on plans it should leave alone);
 *  - it is not functional (moving it changes how often it is evaluated);
 *  - it has a relational descendant (a sub-query): `remapColumnRefs` does not
 *    descend into sub-query bodies, so a reference there would keep the LEFT id on
 *    the right arm;
 *  - type agreement fails for a data column it reads (see `columnTypesAgree`);
 *  - for `union` / `intersect` / `except` only, a data column it reads is not
 *    value-discriminating under the set comparator (see `isValueDiscriminating`).
 *
 * Whole-node refusals: a set operation that surfaces membership-flag columns
 * (`<setop> exists <branch> as <name>` — computed by probing the operands, with
 * write-half lineage), and one whose subtree carries a write (a filter moved below
 * changes which rows reach it).
 *
 * Both operands or neither: a conjunct one operand cannot take has to stay above
 * the set operation for every operand anyway. Pushed conjuncts are moved, not
 * copied, so a re-visit of the residual finds nothing to push (termination).
 */

import { createLogger } from '../../../common/logger.js';
import type { PlanNode, RelationalPlanNode, ScalarPlanNode } from '../../nodes/plan-node.js';
import type { ScalarType } from '../../../common/datatype.js';
import type { OptContext } from '../../framework/context.js';
import { PlanNodeType } from '../../nodes/plan-node-type.js';
import { FilterNode } from '../../nodes/filter.js';
import { SetOperationNode } from '../../nodes/set-operation-node.js';
import { normalizePredicate } from '../../analysis/predicate-normalizer.js';
import { splitConjuncts, combineConjuncts } from '../../analysis/predicate-conjuncts.js';
import { collectPredicateAttributeIds } from '../../analysis/predicate-dependencies.js';
import { hasRelationalDescendant } from '../../analysis/scalar-subqueries.js';
import { remapColumnRefs, type ColumnRefTarget } from '../../analysis/remap-column-refs.js';
import { collationContribution, logicalTypeCanHoldText } from '../../analysis/comparison-collation.js';
import { hasSemanticOrdering, normalizeCollationName } from '../../../util/comparison.js';
import { PlanNodeCharacteristics } from '../../framework/characteristics.js';

const log = createLogger('optimizer:rule:set-operation-predicate-pushdown');

/** What admission needs to know about one data column of the set operation. */
interface DataColumnFacts {
	/** Both operands' column types compare exactly as the resolved output column does. */
	readonly typesAgree: boolean;
	/** Rows the set comparator calls equal carry identical values in this column. */
	readonly valueDiscriminating: boolean;
}

export function ruleSetOperationPredicatePushdown(node: PlanNode, _context: OptContext): PlanNode | null {
	if (node.nodeType !== PlanNodeType.Filter) return null;
	const filter = node as FilterNode;
	const setOp = filter.source;
	if (!(setOp instanceof SetOperationNode)) return null;

	if (setOp.hasSurfacedFlags) return null;
	if (PlanNodeCharacteristics.subtreeHasSideEffects(setOp)) {
		log('set-operation-predicate-pushdown skipped: subtree has side effects');
		return null;
	}

	const columns = describeDataColumns(setOp);
	const dedups = setOp.op !== 'unionAll';

	const pushed: ScalarPlanNode[] = [];
	const residual: ScalarPlanNode[] = [];
	for (const conj of splitConjuncts(normalizePredicate(filter.predicate))) {
		(admitConjunct(conj, columns, dedups) ? pushed : residual).push(conj);
	}
	if (pushed.length === 0) return null;

	const leftPredicate = combineConjuncts(pushed)!;
	const rightPredicate = remapColumnRefs(leftPredicate, rightOperandTargets(setOp));
	const newLeft = new FilterNode(setOp.left.scope, setOp.left, leftPredicate);
	const newRight = new FilterNode(setOp.right.scope, setOp.right, rightPredicate);
	// `withChildren` routes through `SetOperationNode.create`; re-alignment is a
	// no-op because a Filter does not change column types, so output ids survive.
	const newSetOp = setOp.withChildren([newLeft, newRight]) as RelationalPlanNode;

	log('Pushed %d conjunct(s) into both operands of %s (%d residual)', pushed.length, setOp.op, residual.length);

	if (residual.length === 0) return newSetOp;
	return new FilterNode(filter.scope, newSetOp, combineConjuncts(residual)!);
}

function admitConjunct(
	conj: ScalarPlanNode,
	columns: ReadonlyMap<number, DataColumnFacts>,
	dedups: boolean,
): boolean {
	if (hasRelationalDescendant(conj)) return false;
	if (!PlanNodeCharacteristics.isFunctional(conj)) return false;
	let readsData = false;
	for (const id of collectPredicateAttributeIds(conj)) {
		const column = columns.get(id);
		// Not a data output: an outer reference, left as is in both operands.
		if (!column) continue;
		readsData = true;
		if (!column.typesAgree) return false;
		if (dedups && !column.valueDiscriminating) return false;
	}
	return readsData;
}

/** Facts per data output attribute id (= the left operand's data attribute ids). */
function describeDataColumns(setOp: SetOperationNode): Map<number, DataColumnFacts> {
	const outAttrs = setOp.getAttributes();
	const leftAttrs = setOp.left.getAttributes();
	const rightAttrs = setOp.right.getAttributes();
	const facts = new Map<number, DataColumnFacts>();
	for (let k = 0; k < setOp.dataColumnCount(); k++) {
		const resolved = outAttrs[k].type;
		facts.set(outAttrs[k].id, {
			typesAgree: columnTypesAgree(resolved, leftAttrs[k].type) && columnTypesAgree(resolved, rightAttrs[k].type),
			valueDiscriminating: isValueDiscriminating(resolved),
		});
	}
	return facts;
}

/** Map each data output attribute id onto the right operand's attribute at the same position. */
function rightOperandTargets(setOp: SetOperationNode): Map<number, ColumnRefTarget> {
	const outAttrs = setOp.getAttributes();
	const rightAttrs = setOp.right.getAttributes();
	const targets = new Map<number, ColumnRefTarget>();
	for (let k = 0; k < setOp.dataColumnCount(); k++) {
		targets.set(outAttrs[k].id, { attr: rightAttrs[k], columnIndex: k });
	}
	return targets;
}

/**
 * True when a conjunct planned against the set operation's resolved output column
 * compares the same way against this operand's column: the same logical type
 * (identity — `mergeSetOpColumnType` keeps an identical pair's instance), and the
 * same collation contribution (name AND rank — a comparison between two set-op
 * columns resolves by rank, so `NOCASE` declared vs `NOCASE` defaulted can resolve
 * differently against a third column). This also applies to the LEFT operand,
 * whose references the conjunct keeps.
 *
 * NOTE: pessimistic for an operand whose column type differs from the resolved one
 * — a `select null` arm (resolved to the other arm's type), INTEGER ∪ REAL
 * (resolved NUMERIC), a defaulted BINARY arm against a declared NOCASE one. Building
 * the remapped reference with the RESOLVED type instead would recover the first two,
 * but a column reference whose type disagrees with the attribute it names is a shape
 * other analyses (seek-key collation, key normalizers) do not expect.
 */
function columnTypesAgree(resolved: ScalarType, operand: ScalarType): boolean {
	if (resolved.logicalType !== operand.logicalType) return false;
	const a = collationContribution(resolved);
	const b = collationContribution(operand);
	if (!a || !b) return a === b;
	return a.name === b.name && a.rank === b.rank;
}

/**
 * True when the set comparator equates two values of this column only if they
 * are the same value — so any predicate gives them the same answer. Holds when
 * the type has no semantic ordering (JSON and TIMESPAN equate textually different
 * values) and the comparator's collation is BINARY or the type can never hold text
 * (a collation only ever applies to text).
 *
 * NOTE: storage-class comparison also equates `1`, `1n` and `true` (booleans
 * compare as integers). Within one declared integer type these never coexist for
 * one value, but an ANY column could hold both `1` and `true`; that is only a
 * difference if some predicate can tell them apart after a `union` picks one. If
 * such a predicate turns up, exclude ANY (and NUMERIC's bigint/number pair) here.
 * REAL `0.0` and `-0.0` are equated too; no predicate seen tells them apart
 * (`cast(-0.0 as text)` is '0', division by zero is null). If one appears, exclude REAL.
 */
function isValueDiscriminating(resolved: ScalarType): boolean {
	if (hasSemanticOrdering(resolved.logicalType)) return false;
	if (!logicalTypeCanHoldText(resolved.logicalType)) return true;
	return normalizeCollationName(resolved.collationName ?? 'BINARY') === 'BINARY';
}
