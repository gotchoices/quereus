import type * as AST from '../../parser/ast.js';
import type { PlanningContext } from '../planning-context.js';
import { CTENode, type CTEPlanNode, type CTEScopeNode } from '../nodes/cte-node.js';
import { RecursiveCTENode } from '../nodes/recursive-cte-node.js';
import { InternalRecursiveCTERefNode } from '../nodes/internal-recursive-cte-ref-node.js';
import { buildSelectStmt, buildValuesStmt } from './select.js';
import { buildInsertStmt } from './insert.js';
import { buildUpdateStmt } from './update.js';
import { buildDeleteStmt } from './delete.js';
import { buildRowCountExpression } from './row-count-expression.js';
import { buildWithContext } from './select-context.js';
import { splitRecursiveCte, type RecursiveCteShape } from '../analysis/recursive-cte-shape.js';
import { PlanNode, type Attribute, type RelationalPlanNode, type ScalarPlanNode } from '../nodes/plan-node.js';
import { QuereusError, quereusError } from '../../common/errors.js';
import { StatusCode } from '../../common/types.js';
import { RegisteredScope } from '../scopes/registered.js';
import { ColumnReferenceNode } from '../nodes/reference.js';
import { mergeNullability, withNullability, type ScalarType } from '../../common/datatype.js';

/**
 * Builds plan nodes for Common Table Expressions (CTEs) within a WITH clause.
 * Returns a map of CTE names to their corresponding CTENode instances.
 */
export function buildWithClause(
	ctx: PlanningContext,
	withClause: AST.WithClause
): Map<string, CTEScopeNode> {
	const cteNodes = new Map<string, CTEScopeNode>();

	// Is this a statement's OWN leading clause? `buildBlock` marks those (by clause
	// object identity) on the context it builds every top-level statement under; a
	// context that never passed through `buildBlock` marks nothing, which is the
	// conservative answer. Absent the mark, a data-modifying member is rejected below.
	const isTopLevelClause = ctx.topLevelWithClauses?.has(withClause) ?? false;

	// Check for duplicate CTE names
	const cteNames = new Set<string>();
	for (const cte of withClause.ctes) {
		const cteName = cte.name.toLowerCase();
		if (cteNames.has(cteName)) {
			throw new QuereusError(
				`Duplicate CTE name '${cte.name}' in WITH clause`,
				StatusCode.ERROR
			);
		}
		cteNames.add(cteName);
		if (!isTopLevelClause && isDataModifyingCte(cte)) {
			rejectNestedDataModifyingCte(cte);
		}
	}

	// Build each CTE in order
	// Note: For recursive CTEs, we may need to handle forward references
	for (const cte of withClause.ctes) {
		const cteNode = buildCommonTableExpr(ctx, cte, withClause.recursive, cteNodes, withClause.options) as CTEScopeNode;
		cteNodes.set(cte.name.toLowerCase(), cteNode);
	}

	return cteNodes;
}

/**
 * A data-modifying `with` member is legal ONLY in a statement's own leading clause.
 * Only there does anything own its write: `attachUnreferencedDmlCtes` (building/block.ts)
 * guarantees exactly one write per statement execution whether or not the member is read,
 * and it is only ever handed top-level statements. Everywhere else the member's write is
 * driven by whoever happens to reference it — dropped entirely when nothing does, re-driven
 * on every evaluation when the position re-evaluates (a stored view body), and once for the
 * whole statement rather than once per outer row when the position is a correlated subquery.
 *
 * Rejecting rather than defining those cases matches PostgreSQL, and mirrors the sibling
 * reject in `planViewBody` (building/create-view.ts) and `planAssertionBody`, which refuse
 * DML at any depth of a stored body — the whole body, a `from` source, a sub-query, a
 * compound arm — for the same re-drive reason (`building/reject-stored-body-writes.ts`).
 *
 * Sited here — one check on the clause — rather than at each nesting position, so it covers
 * every one at once (`from` sub-query, scalar / `exists` / `in` sub-query, a clause nested
 * inside another CTE body, a compound arm, a stored view / materialized-view / maintained
 * body, an assertion body) plus any position added later: they all funnel through
 * `buildWithContext` or `buildStoredBodyCTEs` into this function.
 */
function rejectNestedDataModifyingCte(cte: AST.CommonTableExpr): never {
	quereusError(
		`WITH member '${cte.name}' is data-modifying (${cte.query.type.toUpperCase()}), which is only allowed in a statement's own leading WITH clause — not in a subquery or a stored view/materialized-view body, where the write would either be dropped or re-driven on every evaluation. Move the mutation to the statement that uses this query.`,
		StatusCode.ERROR,
		undefined,
		cte.query,
	);
}

/**
 * True when `cte`'s body writes rows — an `insert` / `update` / `delete` with a
 * `RETURNING` clause (the parser requires one for a CTE body). Such a CTE is built
 * with `materialize` already on; see the call site in {@link buildCommonTableExpr}.
 */
export function isDataModifyingCte(cte: AST.CommonTableExpr): boolean {
	const t = cte.query.type;
	return t === 'insert' || t === 'update' || t === 'delete';
}

/**
 * Builds a plan node for a single Common Table Expression.
 */
export function buildCommonTableExpr(
	ctx: PlanningContext,
	cte: AST.CommonTableExpr,
	isRecursive: boolean,
	existingCTEs: Map<string, CTEScopeNode>,
	options?: AST.WithClauseOptions
): CTEPlanNode {
	// Definitions visible to THIS member: the enclosing statement's (ctx.cteNodes) with
	// the earlier members of this clause layered on top (a same-named sibling shadows an
	// outer one). Threaded onto the context so a member body that does NOT take an
	// explicit parent-CTE argument — every DML body — still resolves them.
	// Copied rather than aliased: `buildWithClause` keeps adding to `existingCTEs` after
	// this member is built, and a member must not retain a map that grows behind it.
	const visibleCTEs = new Map<string, CTEScopeNode>([...(ctx.cteNodes ?? []), ...existingCTEs]);

	// Create a context that includes previously defined CTEs in scope
	// This allows later CTEs to reference earlier ones
	const cteContext = { ...ctx, cteNodes: visibleCTEs };

	// Add existing CTEs to the scope for forward references
	const cteScope = new RegisteredScope(ctx.scope);
	for (const [cteName, cteNode] of existingCTEs) {
		const attributes = cteNode.getAttributes();
		cteNode.getType().columns.forEach((col, i) => {
			const attr = attributes[i];
			// Register CTE columns with qualified names only to avoid conflicts with table columns
			const qualifiedColumnName = `${cteName}.${col.name.toLowerCase()}`;
			cteScope.registerSymbol(qualifiedColumnName, (exp, s) =>
				new ColumnReferenceNode(s, exp as AST.ColumnExpr, col.type, attr.id, i));
		});
	}
	cteContext.scope = cteScope;

	const recursion = splitRecursiveCte(isRecursive, cte);
	if (recursion) {
		return buildRecursiveCTE(cteContext, cte, recursion, visibleCTEs, options);
	}

	// CTE bodies are QueryExprs; SELECT and VALUES bodies build straight to a
	// relation. DML bodies (RETURNING enforced by the parser) lower through
	// the DML builders — the resulting ReturningNode is the CTE's surface.
	let query: RelationalPlanNode;
	switch (cte.query.type) {
		case 'select':
			query = buildSelectStmt(cteContext, cte.query, visibleCTEs) as RelationalPlanNode;
			break;
		case 'values':
			query = buildValuesStmt(cteContext, cte.query);
			break;
		case 'insert':
			query = buildInsertStmt(cteContext, cte.query) as RelationalPlanNode;
			break;
		case 'update':
			query = buildUpdateStmt(cteContext, cte.query) as RelationalPlanNode;
			break;
		case 'delete':
			query = buildDeleteStmt(cteContext, cte.query) as RelationalPlanNode;
			break;
	}

	// Validate declared column count matches the SELECT projection arity
	if (cte.columns && cte.columns.length > 0) {
		const queryArity = query.getAttributes().length;
		if (cte.columns.length !== queryArity) {
			throw new QuereusError(
				`CTE '${cte.name}' has ${cte.columns.length} declared columns but query produces ${queryArity}`,
				StatusCode.ERROR
			);
		}
	}

	// Preserve the user's explicit hint (or its absence). An unhinted CTE stays
	// `undefined` so the materialization-advisory pass may still decide to
	// materialize it when it is referenced more than once; a synthesized
	// 'not_materialized' default would read as an explicit user opt-out there.
	//
	// A data-modifying body is a different matter: its write must happen exactly ONCE
	// per statement execution no matter how many times the CTE is named, so
	// `materialize` is forced on here rather than left to the advisory pass, and the
	// hint is overridden (NOT MATERIALIZED on a writing body would license a second
	// write). Deciding it here also keeps the write-once guarantee independent of the
	// advisory's reference count. Rationale in docs/runtime-caching.md § Shared CTE
	// materialization.
	//
	// NOTE: this also takes a data-modifying CTE off the streaming path, so its whole
	// RETURNING set is held in memory for the statement even when referenced once and
	// consumed under a LIMIT. Unavoidable for the multi-reference case, and today's
	// RETURNING sets are small; if a bulk write's RETURNING ever needs to stream,
	// buffering could become conditional on the reference count (one FROM mention, no
	// replay needed), while still overriding a NOT MATERIALIZED hint.
	//
	// Resolve the CTE's runtime identity through the per-statement memo
	// (PlanningContext.cteDescriptors): every build of THIS source member within one
	// statement gets the same descriptor, so all its CTENodes share one per-execution
	// buffer in emitCTE — a data-modifying body writes once per statement execution
	// even when the builders plan the member more than once (view write-through,
	// multi-source decomposition, the unreferenced-member sink rebuild in buildBlock).
	//
	// NOTE: sharing the identity can also drop a READ-ONLY member's evaluation count from
	// N to 1 — two builds of one member now feed one buffer when the materialization
	// advisory buffers it, where they used to evaluate independently. Row-identical for a
	// deterministic body, and arguably better for a non-deterministic one (one consistent
	// image). If a body ever needs per-build re-evaluation, the memo has to become
	// conditional on `isDataModifyingCte` rather than universal.
	let tableDescriptor = ctx.cteDescriptors.get(cte);
	if (!tableDescriptor) {
		tableDescriptor = {};
		ctx.cteDescriptors.set(cte, tableDescriptor);
	}

	return new CTENode(
		ctx.scope,
		cte.name,
		cte.columns,
		query,
		cte.materializationHint,
		isRecursive,
		isDataModifyingCte(cte),
		tableDescriptor
	);
}

/**
 * Builds a recursive CTE node from a CTE whose body reads its own rows, split into `shape`.
 */
function buildRecursiveCTE(
	ctx: PlanningContext,
	cte: AST.CommonTableExpr,
	shape: RecursiveCteShape,
	existingCTEs: Map<string, CTEScopeNode>,
	options?: AST.WithClauseOptions
): RecursiveCTENode {
	const body = cte.query as AST.SelectStmt;
	const { base, step, isUnionAll } = shape;

	// VALUES / DML legs would compile but never recurse meaningfully.
	if (step.type !== 'select') {
		throw new QuereusError(
			`Recursive CTE '${cte.name}' recursive leg must be a SELECT (got ${step.type}).`,
			StatusCode.UNSUPPORTED,
			undefined,
			step.loc?.start.line,
			step.loc?.start.column,
		);
	}

	// The body's own `with schema` and `with` clauses cover every query of the compound, as they
	// do in an ordinary one (`buildSelectStmt`), so both cases are built inside them.
	const pathContext = body.schemaPath ? { ...ctx, schemaPath: body.schemaPath } : ctx;
	const { contextWithCTEs: bodyContext, cteNodes: bodyCTEs } = buildWithContext(pathContext, body, existingCTEs);

	// The CTE's own name is not among `bodyCTEs`: in the base case it means an outer object.
	const baseCaseQuery = buildSelectStmt(bodyContext, base, bodyCTEs) as RelationalPlanNode;

	// LIMIT/OFFSET of the body apply to the entire recursive output.
	const limitExpr: ScalarPlanNode | undefined = body.limit ? buildRowCountExpression(bodyContext, body.limit, 'LIMIT') : undefined;
	const offsetExpr: ScalarPlanNode | undefined = body.offset ? buildRowCountExpression(bodyContext, body.offset, 'OFFSET') : undefined;

	// Validate declared column count matches the base case projection arity
	if (cte.columns && cte.columns.length > 0) {
		const queryArity = baseCaseQuery.getAttributes().length;
		if (cte.columns.length !== queryArity) {
			throw new QuereusError(
				`Recursive CTE '${cte.name}' has ${cte.columns.length} declared columns but query produces ${queryArity}`,
				StatusCode.ERROR
			);
		}
	}

	// Determine materialization strategy (recursive CTEs should typically be materialized)
	const materializationHint = cte.materializationHint || 'materialized';

	// Create the final recursive CTE node first (so we have the tableDescriptor)
	const recursiveCTENode = new RecursiveCTENode(
		ctx.scope,
		cte.name,
		cte.columns,
		baseCaseQuery,
		baseCaseQuery, // Temporary - will be replaced with actual recursive case
		isUnionAll,
		materializationHint,
		options?.maxRecursion,
		undefined,
		limitExpr,
		offsetExpr
	);

	// The recursive case reads the CTE's own rows, so a column's nullability is a fixpoint:
	// type the self-reference, build the step, and widen the self-reference by what the
	// CTE now announces (`RecursiveCTENode` merges both cases) until nothing widens. With
	// the base case's types alone, `select n + 1, null from r` left the second column
	// announced NOT NULL, and an `is null` over it folded to false. Each round widens at
	// least one column one step (not null → declared, unverified → nullable), so the loop
	// ends; the common case, where the step widens nothing, builds the step once.
	let workingTypes = recursiveCTENode.getAttributes().map(attr => attr.type);
	for (;;) {
		const recursiveCaseQuery = buildRecursiveCase(bodyContext, cte.name, step, bodyCTEs, recursiveCTENode, workingTypes);
		recursiveCTENode.setRecursiveCaseQuery(recursiveCaseQuery);
		const widened = widenedTypes(workingTypes, recursiveCTENode.getAttributes());
		if (!widened) break;
		workingTypes = widened;
	}

	return recursiveCTENode;
}

/**
 * The recursive case, planned with the CTE's name resolving to the working table whose
 * columns have `workingTypes`.
 */
function buildRecursiveCase(
	ctx: PlanningContext,
	cteName: string,
	recursiveCaseStmt: AST.SelectStmt,
	existingCTEs: Map<string, CTEScopeNode>,
	recursiveCTENode: RecursiveCTENode,
	workingTypes: readonly ScalarType[],
): RelationalPlanNode {
	const attributes = workingTableAttributes(recursiveCTENode, workingTypes);
	const cteType = recursiveCTENode.getType();
	const internalRefNode = new InternalRecursiveCTERefNode(
		ctx.scope,
		cteName,
		attributes,
		{ ...cteType, columns: attributes.map(attr => ({ name: attr.name, type: attr.type })) },
		recursiveCTENode.tableDescriptor
	);

	// Earlier CTEs stay visible; the CTE's own name now means the working table.
	const recursiveCteMap = new Map<string, CTEScopeNode>(existingCTEs);
	recursiveCteMap.set(cteName.toLowerCase(), internalRefNode);

	// On the context too: a `with` clause of the step's own resolves its members through it.
	return buildSelectStmt({ ...ctx, cteNodes: recursiveCteMap }, recursiveCaseStmt, recursiveCteMap) as RelationalPlanNode;
}

/**
 * One fresh attribute per working-table column. The CTE's own attributes reuse the
 * start row's ids; fresh ids keep the recursive step's reads from resolving to a slot
 * of the start row's scan.
 */
function workingTableAttributes(recursiveCTENode: RecursiveCTENode, types: readonly ScalarType[]): Attribute[] {
	return recursiveCTENode.getAttributes().map((attr, index) => ({
		id: PlanNode.nextAttrId(),
		name: attr.name,
		type: types[index],
	}));
}

/**
 * `current` joined with what `announced` says of each column's nullability, or
 * `undefined` when that changes no column.
 */
function widenedTypes(current: readonly ScalarType[], announced: readonly Attribute[]): ScalarType[] | undefined {
	const next = current.map((type, index) => withNullability(type, mergeNullability(type, announced[index].type)));
	return next.some((type, index) => type !== current[index]) ? next : undefined;
}
