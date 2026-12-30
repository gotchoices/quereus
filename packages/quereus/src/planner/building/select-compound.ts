import type * as AST from '../../parser/ast.js';
import type { RelationalPlanNode } from '../nodes/plan-node.js';
import { PlanNode } from '../nodes/plan-node.js';
import type { PlanningContext } from '../planning-context.js';
import type { CTEScopeNode } from '../nodes/cte-node.js';
import type { Scope } from '../scopes/scope.js';
import { SetOperationNode, alignSetOpOperands, type SetOpMembershipSpec } from '../nodes/set-operation-node.js';
import { SortNode, type SortKey } from '../nodes/sort.js';
import { LimitOffsetNode } from '../nodes/limit-offset.js';
import { RegisteredScope } from '../scopes/registered.js';
import { CompoundTailScope } from '../scopes/compound-tail.js';
import { ColumnReferenceNode } from '../nodes/reference.js';
import { buildExpression } from './expression.js';
import { buildRowCountExpression } from './row-count-expression.js';
import { resolveOrdinalOutputColumn } from './select-ordinal.js';
import { unwrapPassthroughSubquery } from '../util/set-op-wrapper.js';
import { buildValuesStmt } from './select.js';
import { buildInsertStmt } from './insert.js';
import { buildUpdateStmt } from './update.js';
import { buildDeleteStmt } from './delete.js';
import { QuereusError } from '../../common/errors.js';
import { StatusCode } from '../../common/types.js';

/**
 * Builds a compound SELECT statement (UNION, INTERSECT, EXCEPT)
 */
export function buildCompoundSelect(
	stmt: AST.SelectStmt,
	contextWithCTEs: PlanningContext,
	cteNodes: Map<string, CTEScopeNode>,
	buildSelectStmt: (ctx: PlanningContext, stmt: AST.SelectStmt, parentCTEs?: Map<string, CTEScopeNode>) => RelationalPlanNode
): RelationalPlanNode {
	if (!stmt.compound) {
		throw new QuereusError('buildCompoundSelect called without compound clause', StatusCode.INTERNAL);
	}

	// The left operand is the statement without the clauses that cover the whole compound. Its
	// ORDER BY / LIMIT / OFFSET are applied below, its WITH is already in `cteNodes`.
	const { compound: _outerCompound, withClause: _outerWith, orderBy: outerOrderBy, limit: outerLimit, offset: outerOffset, ...leftCore } = stmt;

	// A parenthesized LEFT operand that is a compound (`(A∪B) union[…] (C∪D)`) or has clauses
	// of its own (`(A limit 1) union[…] B`) is lifted by the parser into a
	// `select * from (A∪B) as values_N` passthrough wrapper. Building that wrapper as a
	// `select *` ProjectNode over the inner SetOperationNode would mis-count the inner's
	// surfaced flag columns as DATA columns at the outer arity check, throwing for a flagged
	// parallel-sibling view (`set-op-leftwrap-arity`). Unwrap the wrapper so the operand plan
	// IS the inner compound — a first-class subtree operand the existing dataArity / flagCount
	// recursion (`nestable-flagged-set-ops`) already handles. Only redirect to a SELECT inner;
	// a VALUES / DML inner stays the wrapper (its data arity is its column count — no surfaced
	// flags to miscount).
	const leftToBuild = unwrapToSelect(leftCore as AST.SelectStmt);
	const leftPlan = buildSelectStmt(contextWithCTEs, leftToBuild, cteNodes) as RelationalPlanNode;

	// Right side: any QueryExpr. A SELECT leg keeps its own ORDER BY/LIMIT/OFFSET: the parser
	// gives an unparenthesized leg's trailing clauses to the outer compound, so what is on the
	// leg was written inside its parentheses. VALUES legs build directly. DML legs
	// (RETURNING enforced by the parser) build through the standard DML
	// builders; their RETURNING projection supplies the compound-leg arity.
	const rightStmt = stmt.compound.select;
	let rightPlan: RelationalPlanNode;
	switch (rightStmt.type) {
		case 'select':
			// Symmetric unwrap: a (defensively) parenthesized compound right operand also builds
			// as a direct SetOperationNode subtree operand rather than an opaque `select *`.
			rightPlan = buildSelectStmt(contextWithCTEs, unwrapToSelect(rightStmt), cteNodes) as RelationalPlanNode;
			break;
		case 'values':
			rightPlan = buildValuesStmt(contextWithCTEs, rightStmt);
			break;
		case 'insert':
			rightPlan = buildInsertStmt(contextWithCTEs, rightStmt) as RelationalPlanNode;
			break;
		case 'update':
			rightPlan = buildUpdateStmt(contextWithCTEs, rightStmt) as RelationalPlanNode;
			break;
		case 'delete':
			rightPlan = buildDeleteStmt(contextWithCTEs, rightStmt) as RelationalPlanNode;
			break;
	}

	// Membership-flag columns (`<setop> exists <branch> as <name>`, read half). Mint a
	// stable attribute id per clause (once, here — so it survives `withChildren`
	// rebuilds) and pass the specs into the SetOperationNode, which appends one boolean
	// `{true,false}` NOT NULL flag column per spec AFTER the data columns. The flag
	// resolves by its `as` name through `createSetOperationScope` (which iterates the
	// appended columns), so an outer ORDER BY / the enclosing view can reference it.
	let membership: SetOpMembershipSpec[] | undefined;
	if (stmt.compound.existence && stmt.compound.existence.length > 0) {
		if (stmt.compound.op === 'diff') {
			// Defensive: the parser already rejects membership on DIFF (ambiguous over its
			// two EXCEPTs). Guard here too so a hand-built AST cannot smuggle it through.
			throw new QuereusError('membership columns are not valid on DIFF (symmetric difference)', StatusCode.ERROR);
		}
		membership = stmt.compound.existence.map(e => ({ attrId: PlanNode.nextAttrId(), name: e.name, branch: e.branch }));
	}

	// Expand DIFF as (A EXCEPT B) UNION (B EXCEPT A). Align the ORIGINAL operands
	// once, before the expansion, so both inner EXCEPTs see the same aligned pair
	// (aligning per-node would convert each independently and hand the outer UNION
	// a third combination); the `create` calls then re-align to a no-op.
	let setNode: RelationalPlanNode;
	if (stmt.compound.op === 'diff') {
		const [alignedLeft, alignedRight] = alignSetOpOperands(contextWithCTEs.scope, leftPlan, rightPlan);
		const leftMinusRight = SetOperationNode.create(contextWithCTEs.scope, alignedLeft, alignedRight, 'except');
		const rightMinusLeft = SetOperationNode.create(contextWithCTEs.scope, alignedRight, alignedLeft, 'except');
		setNode = SetOperationNode.create(contextWithCTEs.scope, leftMinusRight, rightMinusLeft, 'union');
	} else {
		setNode = SetOperationNode.create(contextWithCTEs.scope, leftPlan, rightPlan, stmt.compound.op, membership);
	}

	// After set operation, apply ORDER BY / LIMIT / OFFSET from the *outer* (original) statement
	let input: RelationalPlanNode = setNode;

	// Build scope for output columns
	const setScope = createSetOperationScope(input, contextWithCTEs.scope);
	const selectContext: PlanningContext = { ...contextWithCTEs, scope: setScope };

	// Apply outer modifiers
	input = applyOuterOrderBy(input, outerOrderBy, selectContext);
	input = applyOuterLimitOffset(input, outerLimit, outerOffset, selectContext);

	return input;
}

/**
 * Resolve a set-op operand SELECT to the inner compound it parenthesizes, when it is a pure
 * passthrough wrapper (`select * from (<select>) as values_N`) over a SELECT inner. Returns the
 * inner SELECT so the operand builds as a direct `SetOperationNode` subtree operand; otherwise
 * returns the operand unchanged. A VALUES / DML inner is NOT redirected — `buildSelectStmt`
 * takes a `SelectStmt`, and such an inner has no surfaced flags to miscount, so the opaque
 * wrapper (whose data arity is its column count) is already correct.
 */
function unwrapToSelect(sel: AST.SelectStmt): AST.SelectStmt {
	const inner = unwrapPassthroughSubquery(sel);
	return inner && inner.type === 'select' ? inner : sel;
}

/**
 * Creates the scope of the compound's trailing clauses: its output columns first, then
 * whatever {@link CompoundTailScope} lets through of the statement's scope.
 */
function createSetOperationScope(setNode: RelationalPlanNode, statementScope: Scope): RegisteredScope {
	const setScope = new RegisteredScope(new CompoundTailScope(statementScope));
	const attrs = setNode.getAttributes();

	setNode.getType().columns.forEach((c, i: number) => {
		const attr = attrs[i];
		// Ensure column has a name - use attribute name as fallback
		const columnName = c.name || attr.name;
		if (!columnName) {
			throw new QuereusError(`Column at index ${i} has no name in set operation`, StatusCode.ERROR);
		}
		setScope.registerSymbol(columnName.toLowerCase(), (exp: AST.Expression, s: Scope) =>
			new ColumnReferenceNode(s, exp as AST.ColumnExpr, c.type, attr.id, i));
	});

	return setScope;
}

/**
 * Applies ORDER BY clause from outer compound statement
 */
function applyOuterOrderBy(
	input: RelationalPlanNode,
	outerOrderBy: AST.OrderByClause[] | undefined,
	selectContext: PlanningContext
): RelationalPlanNode {
	if (outerOrderBy && outerOrderBy.length > 0) {
		const sortKeys: SortKey[] = outerOrderBy.map((ob) => {
			// A bare positional ordinal (`order by 1`) maps to the compound's Nth
			// OUTPUT column, inheriting its resolved type/collation; any other
			// expression shape builds normally against the set-op output scope.
			const ordinalRef = resolveOrdinalOutputColumn(ob.expr, input, selectContext.scope);
			return {
				expression: ordinalRef ?? buildExpression(selectContext, ob.expr),
				direction: ob.direction,
				nulls: ob.nulls,
			};
		});
		return new SortNode(selectContext.scope, input, sortKeys);
	}
	return input;
}

/**
 * Applies LIMIT and OFFSET clauses from outer compound statement
 */
function applyOuterLimitOffset(
	input: RelationalPlanNode,
	outerLimit: AST.Expression | undefined,
	outerOffset: AST.Expression | undefined,
	selectContext: PlanningContext
): RelationalPlanNode {
	if (outerLimit || outerOffset) {
		const limitExpr = outerLimit ? buildRowCountExpression(selectContext, outerLimit, 'LIMIT') : undefined;
		const offsetExpr = outerOffset ? buildRowCountExpression(selectContext, outerOffset, 'OFFSET') : undefined;
		return new LimitOffsetNode(selectContext.scope, input, limitExpr, offsetExpr);
	}
	return input;
}
