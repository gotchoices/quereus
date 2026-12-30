/**
 * Rule: Scalar Common Subexpression Elimination (CSE)
 *
 * Detects duplicate scalar expression computations across a ProjectNode and
 * the Filter / Sort operators directly under it, then injects a ProjectNode
 * that computes each deduplicated expression once and has the other occurrences
 * read its column.
 *
 * An expression can raise an error (`integer('abc')`, or a function an application
 * registered), so sharing must never evaluate one for a row for which the query as
 * written would not. The chain is therefore walked bottom-up, one operator at a time,
 * and an expression is computed directly below an operator only when
 * - that operator evaluates it for EVERY row it reads (see `alwaysEvaluatedOperands`
 *   and `alwaysEvaluates`), and
 * - it occurs at least twice in that operator and the ones above it.
 * An expression that fails the first test at one operator may pass it at a higher one:
 * above a filter, the rows the filter rejects are gone.
 *
 * Guards:
 * - Only deduplicate deterministic, side-effect-free expressions
 * - Skip bare column references and literals (cost 0, cheap to recompute), and a
 *   comparison of a column with a literal or parameter, or an AND / OR of those (cheap,
 *   and seek keys)
 * - Require at least 2 occurrences of the same fingerprint
 * - Do not share below filters whose conditions predicate pushdown would then reorder
 *   (see `pushdownBypassesGuard`)
 *
 * Pass: Structural (top-down)
 * Node type: PlanNodeType.Project
 */

import { createLogger } from '../../../common/logger.js';
import type { PlanNode, ScalarPlanNode, Attribute, RelationalPlanNode } from '../../nodes/plan-node.js';
import { PlanNode as PlanNodeClass } from '../../nodes/plan-node.js';
import type { OptContext } from '../../framework/context.js';
import type { Scope } from '../../scopes/scope.js';
import { PlanNodeType } from '../../nodes/plan-node-type.js';
import { ProjectNode, type Projection } from '../../nodes/project-node.js';
import { FilterNode } from '../../nodes/filter.js';
import { SortNode } from '../../nodes/sort.js';
import { ColumnReferenceNode } from '../../nodes/reference.js';
import { BinaryOpNode, CaseExprNode, CastNode } from '../../nodes/scalar.js';
import { fingerprintExpression } from '../../analysis/expression-fingerprint.js';
import { isComparisonOperator } from '../../analysis/comparison-collation.js';
import { splitConjuncts, combineConjuncts } from '../../analysis/predicate-conjuncts.js';
import { collectPredicateAttributeIds } from '../../analysis/predicate-dependencies.js';
import { normalizePredicate } from '../../analysis/predicate-normalizer.js';

const log = createLogger('optimizer:rule:scalar-cse');

/** One operator of the chain, with the scalar expressions it evaluates per row. */
interface ChainOperator {
	readonly node: FilterNode | SortNode | ProjectNode;
	/** In evaluation order. A filter contributes its conjuncts, never the AND that joins them. */
	readonly expressions: readonly ScalarPlanNode[];
}

/** The occurrences of one expression, by fingerprint. */
interface Occurrences {
	/** Distinct node instances: one node object reached twice counts once. */
	readonly nodes: Set<ScalarPlanNode>;
	/** An occurrence the lowest operator evaluates for every row it reads, if there is one. */
	unconditional?: ScalarPlanNode;
}

type Fingerprinter = (node: ScalarPlanNode) => string;

/** The operand under any chain of casts. Classification only: nothing here rewrites the operand. */
function underCasts(node: ScalarPlanNode): ScalarPlanNode {
	let cur = node;
	while (cur instanceof CastNode) cur = cur.operand;
	return cur;
}

/**
 * A comparison between a column and a literal or parameter (`a = 1`, `? < b`), or an AND / OR
 * built only from such comparisons: little dearer than the column reads the rule already
 * skips, and the shapes constraint extraction turns into index seek keys. Sharing one through
 * a computed column hides it from extraction, so `(a = 1 and b = 10) or (a = 1 and b = 20)`
 * would scan instead of seeking an index on `(a, b)`, to save a comparison or two per row.
 *
 * Such a predicate cannot raise an error either (a cast is lenient, a comparison total),
 * which `pushdownBypassesGuard` relies on.
 */
function isColumnConstantPredicate(node: ScalarPlanNode): boolean {
	if (!(node instanceof BinaryOpNode)) return false;
	const op = node.expression.operator;
	if (op === 'AND' || op === 'OR') {
		return isColumnConstantPredicate(node.left) && isColumnConstantPredicate(node.right);
	}
	if (!isComparisonOperator(op)) return false;
	const isColumn = (n: ScalarPlanNode) => underCasts(n).nodeType === PlanNodeType.ColumnReference;
	const isConstant = (n: ScalarPlanNode) => {
		const t = underCasts(n).nodeType;
		return t === PlanNodeType.Literal || t === PlanNodeType.ParameterReference;
	};
	return (isColumn(node.left) && isConstant(node.right)) || (isConstant(node.left) && isColumn(node.right));
}

/** May this expression be computed once and shared at all? */
function isShareable(node: ScalarPlanNode): boolean {
	return node.nodeType !== PlanNodeType.ColumnReference
		&& node.nodeType !== PlanNodeType.Literal
		&& node.nodeType !== PlanNodeType.ParameterReference
		&& !isColumnConstantPredicate(node)
		&& node.physical.deterministic !== false
		// Deduplicating N copies of a `(insert ... returning ...)` scalar into a single
		// shared computation would silently change the number of writes.
		&& node.physical.readonly !== false;
}

/**
 * How many of `node`'s leading children are evaluated whenever `node` is. AND, OR and CASE
 * are the only scalar operators whose emitters skip an operand (`runtime/emit/binary.ts`,
 * `runtime/emit/case.ts`); a scalar emitter that starts to do so has to be added here.
 *
 * NOTE: AND / OR skip the right operand only when it holds a subquery, so counting just the
 * left one loses some sharing that would be safe. If that ever costs a query, ask
 * `binary.ts`'s `usesShortCircuit` instead.
 */
function alwaysEvaluatedOperands(node: ScalarPlanNode): number {
	if (node instanceof CaseExprNode) return node.baseExpr ? 2 : 1; // [base,] first WHEN
	if (node instanceof BinaryOpNode) {
		const op = node.expression.operator;
		if (op === 'AND' || op === 'OR') return 1;
	}
	return Infinity;
}

/** Does `operator` evaluate its expression at `index` for every row it reads? A filter stops at the first condition that rejects. */
function alwaysEvaluates(operator: ChainOperator, index: number): boolean {
	return index === 0 || !(operator.node instanceof FilterNode);
}

/** Visit every shareable subexpression of `root`, saying whether it is evaluated for every row. */
function visitShareable(
	root: ScalarPlanNode,
	unconditional: boolean,
	visit: (node: ScalarPlanNode, unconditional: boolean) => void,
): void {
	if (!isShareable(root)) return;
	visit(root, unconditional);

	const always = alwaysEvaluatedOperands(root);
	root.getChildren().forEach((child, i) => {
		if (child.getType().typeClass === 'scalar') {
			visitShareable(child as ScalarPlanNode, unconditional && i < always, visit);
		}
	});
}

function toChainOperator(node: ChainOperator['node']): ChainOperator {
	if (node instanceof FilterNode) return { node, expressions: splitConjuncts(node.predicate) };
	if (node instanceof SortNode) return { node, expressions: node.sortKeys.map(key => key.expression) };
	return { node, expressions: node.projections.map(proj => proj.node) };
}

/** The Filter / Sort operators under `project` and `project` itself, bottom-up, and what they read. */
function collectChain(project: ProjectNode): { operators: ChainOperator[]; bottomSource: RelationalPlanNode } {
	const operators = [toChainOperator(project)];
	let current: RelationalPlanNode = project.source;
	while (current instanceof FilterNode || current instanceof SortNode) {
		operators.unshift(toChainOperator(current));
		current = current.source;
	}
	return { operators, bottomSource: current };
}

/** `operator` over `source`, evaluating its (possibly rewritten) expressions. */
function rebuildOperator({ node, expressions }: ChainOperator, source: RelationalPlanNode): RelationalPlanNode {
	if (!(node instanceof FilterNode)) return node.withChildren([source, ...expressions]) as RelationalPlanNode;

	const written = splitConjuncts(node.predicate);
	const predicate = expressions.every((expr, i) => expr === written[i]) ? node.predicate : combineConjuncts([...expressions])!;
	return node.withChildren([source, predicate]) as RelationalPlanNode;
}

/**
 * The expressions worth computing once below `operators[0]`, by fingerprint. Each maps to
 * the occurrence to compute: always one that `operators[0]` evaluates for every row.
 */
function findShared(operators: readonly ChainOperator[], fingerprint: Fingerprinter): Map<string, ScalarPlanNode> {
	const groups = new Map<string, Occurrences>();
	operators.forEach((operator, height) => operator.expressions.forEach((expr, index) => {
		visitShareable(expr, height === 0 && alwaysEvaluates(operator, index), (node, unconditional) => {
			const key = fingerprint(node);
			let group = groups.get(key);
			if (!group) groups.set(key, group = { nodes: new Set() });
			group.nodes.add(node);
			if (unconditional) group.unconditional ??= node;
		});
	}));

	const shared = new Map<string, ScalarPlanNode>();
	for (const [key, { nodes, unconditional }] of groups) {
		if (unconditional && nodes.size >= 2) shared.set(key, unconditional);
	}
	return shared;
}

/**
 * A Project over `source` that passes every column through and appends one computed column
 * per shared expression, plus the reference that reads each, by fingerprint.
 */
function injectSharedColumns(
	scope: Scope,
	source: RelationalPlanNode,
	shared: ReadonlyMap<string, ScalarPlanNode>,
): { project: ProjectNode; references: Map<string, ColumnReferenceNode> } {
	const sourceAttributes = source.getAttributes();
	const columnReference = (attr: Attribute, index: number) =>
		new ColumnReferenceNode(scope, { type: 'column', name: attr.name }, attr.type, attr.id, index);

	const projections: Projection[] = sourceAttributes.map((attr, i) => ({
		node: columnReference(attr, i),
		alias: attr.name,
		attributeId: attr.id,
	}));
	const attributes: Attribute[] = sourceAttributes.map(attr => ({ ...attr }));
	const references = new Map<string, ColumnReferenceNode>();

	for (const [key, node] of shared) {
		const id = PlanNodeClass.nextAttrId();
		const attr: Attribute = {
			id,
			name: `$cse_${id}`,
			type: node.getType(),
			sourceRelation: 'cse',
			relationName: 'cse',
		};
		references.set(key, columnReference(attr, attributes.length));
		projections.push({ node, alias: attr.name, attributeId: id });
		attributes.push(attr);
	}

	return {
		project: new ProjectNode(scope, source, projections, undefined, attributes, true),
		references,
	};
}

/** `expr` with every shared subexpression replaced by the reference that reads its column. */
function readShared(
	expr: ScalarPlanNode,
	references: ReadonlyMap<string, ColumnReferenceNode>,
	fingerprint: Fingerprinter,
): ScalarPlanNode {
	// Nothing inside a column-constant predicate was collected, so nothing there is replaced.
	if (isColumnConstantPredicate(expr)) return expr;
	if (isShareable(expr)) {
		const reference = references.get(fingerprint(expr));
		if (reference) return reference;
	}

	const children = expr.getChildren();
	const replaced = children.map(child => child.getType().typeClass === 'scalar'
		? readShared(child as ScalarPlanNode, references, fingerprint)
		: child);
	return replaced.some((child, i) => child !== children[i]) ? expr.withChildren(replaced) as ScalarPlanNode : expr;
}

/**
 * Would sharing below these conditions let predicate pushdown run one of them ahead of the
 * one that guards it? `conditions` are those of every filter of the chain, in evaluation
 * order: pushdown crosses a Sort, and filter-merge joins the filters it then finds adjacent,
 * so a condition of a higher filter can overtake one of a lower filter too.
 *
 * Pushdown carries a condition below the injected Project unless it reads one of the
 * Project's own columns (`canPushBelowProject`), so a condition that reads
 * no shared column overtakes every earlier one that does. That is harmless only for a
 * condition that cannot raise an error.
 *
 * Reads the normalized conditions because pushdown does: `not (a or b)` is two of them.
 *
 * NOTE: `x is null`, `x in (1, 2)` and the like cannot raise an error either, but are treated
 * as if they could. That only costs the sharing; widen the test if it ever matters.
 */
function pushdownBypassesGuard(conditions: readonly ScalarPlanNode[], sharedIds: ReadonlySet<number>): boolean {
	const readsShared = (expr: ScalarPlanNode) => [...collectPredicateAttributeIds(expr)].some(id => sharedIds.has(id));

	let sharedColumnRead = false;
	for (const condition of conditions) {
		// Ask before normalizing, which turns `x = 1 or x = 2` into an IN. A comparison of a
		// shared column with a constant is not harmless here: it may be the guard.
		if (isColumnConstantPredicate(condition) && !readsShared(condition)) continue;
		for (const conjunct of splitConjuncts(normalizePredicate(condition))) {
			if (readsShared(conjunct)) {
				sharedColumnRead = true;
			} else if (sharedColumnRead && !isColumnConstantPredicate(conjunct)) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Share what can be computed once directly below `operators[0]`: the injected Project over
 * `source`, and `operators` reading its columns. Null when nothing can.
 */
function shareBelow(
	scope: Scope,
	source: RelationalPlanNode,
	operators: readonly ChainOperator[],
	fingerprint: Fingerprinter,
): { source: ProjectNode; operators: ChainOperator[] } | null {
	const shared = findShared(operators, fingerprint);
	if (shared.size === 0) return null;

	const { project, references } = injectSharedColumns(scope, source, shared);
	const rewritten = operators.map(({ node, expressions }) => ({
		node,
		expressions: expressions.map(expr => readShared(expr, references, fingerprint)),
	}));

	const sharedIds = new Set([...references.values()].map(reference => reference.attributeId));
	const conditions = rewritten.flatMap(({ node, expressions }) => node instanceof FilterNode ? expressions : []);
	if (pushdownBypassesGuard(conditions, sharedIds)) {
		log('Not sharing below %s: pushdown would run a condition ahead of its guard', operators[0].node.nodeType);
		return null;
	}

	log('Sharing %d expression(s) below %s', shared.size, operators[0].node.nodeType);
	return { source: project, operators: rewritten };
}

/** `fingerprintExpression`, remembered per node: each operator of the chain re-reads the ones above it. */
function createFingerprinter(): Fingerprinter {
	const known = new Map<ScalarPlanNode, string>();
	return node => {
		let result = known.get(node);
		if (result === undefined) known.set(node, result = fingerprintExpression(node));
		return result;
	};
}

export function ruleScalarCSE(node: PlanNode, _context: OptContext): PlanNode | null {
	if (!(node instanceof ProjectNode)) return null;

	const { operators, bottomSource } = collectChain(node);
	const fingerprint = createFingerprinter();

	let source = bottomSource;
	let pending = operators;
	let changed = false;
	while (pending.length > 0) {
		const sharing = shareBelow(node.scope, source, pending, fingerprint);
		if (sharing) {
			({ source, operators: pending } = sharing);
			changed = true;
		}
		source = rebuildOperator(pending[0], source);
		pending = pending.slice(1);
	}

	return changed ? source : null;
}
