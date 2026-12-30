import type * as AST from '../../parser/ast.js';
import type { RelationalPlanNode, ScalarPlanNode } from '../nodes/plan-node.js';
import type { PlanningContext } from '../planning-context.js';
import type { Scope } from '../scopes/scope.js';
import { ProjectNode, type Projection } from '../nodes/project-node.js';
import { DistinctNode } from '../nodes/distinct-node.js';
import { SortNode, type SortKey } from '../nodes/sort.js';
import { LimitOffsetNode } from '../nodes/limit-offset.js';
import { ShadowScope } from '../scopes/shadow.js';
import { RegisteredScope } from '../scopes/registered.js';
import { ColumnReferenceNode } from '../nodes/reference.js';
import { buildRowCountExpression } from './row-count-expression.js';
import { CapabilityDetectors, PlanNodeCharacteristics } from '../framework/characteristics.js';
import { referencesAnyAttr } from '../analysis/equi-correlation.js';
import {
	buildOrdinalAwareExpression, buildSelectListEntry, resolveOrdinalOutputColumn, resolveOrdinalReference,
	type SelectListEntry,
} from './select-ordinal.js';
import { redirectPostAggregate, type GroupedRedirectContext } from './select-aggregates.js';

/**
 * Creates final output projections and applies result column aliases.
 *
 * Applies ORDER BY as well when a sort key reads an input column the projection does not
 * put out (`preAggregateSort` is then true): the sort goes below the projection, which
 * still has every input column. Above it, such a key would lean on the projection's live
 * source row, and an optimizer rule that sees only the select list
 * (`ruleProjectionPruning`, join elimination) may have removed the column from that row.
 */
export function buildFinalProjections(
	input: RelationalPlanNode,
	projections: Projection[],
	selectScope: Scope,
	stmt: AST.SelectStmt,
	selectContext: PlanningContext,
	preserveInputColumns: boolean,
	selectList: readonly SelectListEntry[]
): {
	output: RelationalPlanNode;
	finalContext: PlanningContext;
	projectionScope?: RegisteredScope;
	preAggregateSort: boolean;
} {
	if (projections.length === 0) {
		return { output: input, finalContext: selectContext, preAggregateSort: false };
	}

	// Skip ProjectNode entirely for identity projections (SELECT * equivalent)
	// This avoids unnecessary per-row overhead when all columns pass through unchanged
	if (isIdentityProjection(projections, input)) {
		return { output: input, finalContext: selectContext, preAggregateSort: false };
	}

	const project = (source: RelationalPlanNode) =>
		new ProjectNode(selectScope, source, projections, undefined, undefined, preserveInputColumns);

	const orderBy = stmt.orderBy ?? [];
	const unsorted = project(input);
	const sortKeys = sortReadsUnselectedColumn(input, unsorted, orderBy, selectContext, selectList)
		? buildPreProjectionSortKeys(unsorted, orderBy, selectContext, selectList)
		: undefined;
	const output = sortKeys ? project(new SortNode(selectScope, input, sortKeys)) : unsorted;

	return {
		output,
		// The output columns are not merged into the context here: the caller decides
		// where they become visible.
		finalContext: selectContext,
		projectionScope: createProjectionOutputScope(output),
		preAggregateSort: sortKeys !== undefined
	};
}

/**
 * Whether a sort above `projection` would read a column of `input` that `projection` does
 * not put out. Judged on the built keys, so that a column inside a function call or a
 * subquery counts, and a column of an enclosing query does not.
 */
function sortReadsUnselectedColumn(
	input: RelationalPlanNode,
	projection: ProjectNode,
	orderBy: readonly AST.OrderByClause[],
	selectContext: PlanningContext,
	selectList: readonly SelectListEntry[]
): boolean {
	const unselected = new Set(input.getAttributes().map(attr => attr.id));
	for (const attr of projection.getAttributes()) unselected.delete(attr.id);

	const { sortKeys } = buildPostProjectionSortKeys(orderBy, selectContext, {
		projectionScope: createProjectionOutputScope(projection),
		selectList,
		outputRelation: projection,
	});
	return sortKeys.some(key => referencesAnyAttr(key.expression, unselected));
}

/**
 * Builds the ORDER BY keys for a sort BELOW `projection`, where its output columns do not
 * exist yet. A name of an output column therefore stands for the select-list item behind
 * it, built again from the input columns; every other name is looked up in the input.
 *
 * Returns undefined when a key names an item that is non-deterministic or writes. Building
 * that item again would sort by a value other than the one returned, or write twice, so
 * the sort has to read it from the projection's output.
 *
 * NOTE: that sort reads the unselected columns from the projection's live source row, so it
 * still fails with "No row context found" when `ruleProjectionPruning` removes one from the
 * view or subquery below. To close that, compute the item in an extra projection under the
 * sort and let the final projection read it.
 */
function buildPreProjectionSortKeys(
	projection: ProjectNode,
	orderBy: readonly AST.OrderByClause[],
	inputContext: PlanningContext,
	selectList: readonly SelectListEntry[]
): SortKey[] | undefined {
	const namedItems: ScalarPlanNode[] = [];
	const outputNames = createOutputNameScope(projection, index => {
		const item = buildSelectListEntry(inputContext, selectList[index]);
		namedItems.push(item);
		return item;
	});
	const namedContext = { ...inputContext, scope: new ShadowScope([outputNames, inputContext.scope]) };

	const sortKeys = orderBy.map(({ expr, direction, nulls }): SortKey => {
		// A position stands for the item as it is written, so the names inside it are the input's.
		const isPosition = resolveOrdinalReference(expr, selectList, 'ORDER BY') !== null;
		const context = isPosition ? inputContext : namedContext;
		return { expression: buildOrdinalAwareExpression(context, expr, selectList, 'ORDER BY'), direction, nulls };
	});
	return namedItems.every(item => PlanNodeCharacteristics.isFunctional(item)) ? sortKeys : undefined;
}

/**
 * Applies DISTINCT if specified
 */
export function applyDistinct(
	input: RelationalPlanNode,
	stmt: AST.SelectStmt,
	selectScope: Scope
): RelationalPlanNode {
	if (stmt.distinct) {
		return new DistinctNode(selectScope, input);
	}
	return input;
}

/**
 * Everything {@link applyOrderBy} needs beyond the plan/statement/context trio. An
 * options object rather than a positional tail: both call sites (select.ts)
 * differ only in which of these they supply, and two are bare booleans — a
 * mis-ordered or omitted positional argument was invisible at the call site and
 * type-checked.
 */
export interface OrderByOptions {
	/** ORDER BY was already applied below the aggregate or the final projection; skip it here. */
	preAggregateSort?: boolean;
	/** Output scope of the final projection, so sort keys can name SELECT-list aliases. */
	projectionScope?: RegisteredScope;
	/** Whether aggregate function references are legal in the sort keys. */
	allowAggregates?: boolean;
	/** SELECT-list entries, for resolving positional (`order by 1`) references. */
	selectList?: readonly SelectListEntry[];
	/**
	 * The node whose output attributes ARE this SELECT's result columns (the final
	 * `ProjectNode`, or the source itself for an identity `select *`). A positional
	 * ORDER BY reference then binds to output position N directly — see
	 * {@link resolveOrdinalOutputColumn}. The sort this builds sits ABOVE that
	 * relation, so the reference resolves at runtime.
	 */
	outputRelation?: RelationalPlanNode;
	/**
	 * A GROUPED query's {@link GroupedRedirectContext}. A sort key that fell through
	 * the output scopes and bound to a *pre-aggregate* attribute (`order by wg.a` or
	 * `order by upper(wg.a)` against `group by a`) is rewritten onto the
	 * AggregateNode's own output column, so the key reads the grouped row rather than
	 * a base-table column that row never carried.
	 */
	groupedRedirect?: GroupedRedirectContext;
}

/**
 * Applies ORDER BY clause if not already applied. See {@link OrderByOptions} for the
 * knobs each call site sets.
 */
export function applyOrderBy(
	input: RelationalPlanNode,
	stmt: AST.SelectStmt,
	selectContext: PlanningContext,
	options: OrderByOptions = {}
): RelationalPlanNode {
	if (!stmt.orderBy || stmt.orderBy.length === 0 || options.preAggregateSort) return input;
	const { scope, sortKeys } = buildPostProjectionSortKeys(stmt.orderBy, selectContext, options);
	return new SortNode(scope, input, sortKeys);
}

/** Builds the ORDER BY keys for a sort above the final projection, and the scope they are built in. */
function buildPostProjectionSortKeys(
	orderBy: readonly AST.OrderByClause[],
	selectContext: PlanningContext,
	options: OrderByOptions
): { scope: Scope; sortKeys: SortKey[] } {
	const { projectionScope, allowAggregates = false, selectList = [], outputRelation, groupedRedirect } = options;

	// Merge projection scope if available so ORDER BY can reference output column aliases
	const scope = projectionScope
		? new ShadowScope([projectionScope, selectContext.scope])
		: selectContext.scope;
	const orderByContext = { ...selectContext, scope };

	// Alignment guard: bind by output position only when the relation really does
	// publish one attribute per SELECT-list column. The grouped path may skip its
	// final projection when the AggregateNode's own output already IS the select
	// list, in which case the relation advertises every grouping key it computes —
	// more columns than the select list names, so positional binding would hand
	// back the wrong column. That shape keeps the select-list fallback below.
	// (The window path DOES publish one attribute per select-list column, stars
	// included, so it binds positionally.)
	const alignedOutput = outputRelation && outputRelation.getAttributes().length === selectList.length
		? outputRelation
		: undefined;

	const sortKeys = orderBy.map((orderByClause): SortKey => {
		const positional = alignedOutput
			? resolveOrdinalOutputColumn(orderByClause.expr, alignedOutput, scope)
			: null;
		const built = positional
			?? buildOrdinalAwareExpression(orderByContext, orderByClause.expr, selectList, 'ORDER BY', allowAggregates);
		return {
			expression: redirectPostAggregate(built, groupedRedirect, scope),
			direction: orderByClause.direction,
			nulls: orderByClause.nulls
		};
	});
	return { scope, sortKeys };
}

/**
 * Applies LIMIT and OFFSET clauses
 */
export function applyLimitOffset(
	input: RelationalPlanNode,
	stmt: AST.SelectStmt,
	selectContext: PlanningContext,
	projectionScope?: RegisteredScope
): RelationalPlanNode {
	if (stmt.limit || stmt.offset) {
		// Merge projection scope if available so LIMIT/OFFSET can reference output column aliases
		let limitContext = selectContext;
		if (projectionScope) {
			const combinedScope = new ShadowScope([projectionScope, selectContext.scope]);
			limitContext = { ...selectContext, scope: combinedScope };
		}

		const limitExpression = stmt.limit ? buildRowCountExpression(limitContext, stmt.limit, 'LIMIT') : undefined;
		const offsetExpression = stmt.offset ? buildRowCountExpression(limitContext, stmt.offset, 'OFFSET') : undefined;
		return new LimitOffsetNode(limitContext.scope, input, limitExpression, offsetExpression);
	}
	return input;
}

/**
 * Creates a scope for projection output columns
 */
export function createProjectionOutputScope(projectionNode: RelationalPlanNode): RegisteredScope {
	const attributes = projectionNode.getAttributes();
	const { columns } = projectionNode.getType();
	return createOutputNameScope(projectionNode, (index, expression, scope) =>
		new ColumnReferenceNode(scope, expression as AST.ColumnExpr, columns[index].type, attributes[index].id, index));
}

/**
 * A scope of the output column names of `relation`, each resolved by `build` from the
 * column's index.
 *
 * An unaliased parameter in the select list is an output column named like the parameter
 * (`?`, `:rate`). Those names are left out: parameters are looked up by the same key, so a
 * `?` in the clause would find the column instead of its own value.
 */
function createOutputNameScope(
	relation: RelationalPlanNode,
	build: (index: number, expression: AST.Expression, scope: Scope) => ScalarPlanNode
): RegisteredScope {
	const names = new RegisteredScope();
	relation.getType().columns.forEach(({ name }, index) => {
		if (name === '?' || name.startsWith(':')) return;
		names.registerSymbol(name.toLowerCase(), (expression, scope) => build(index, expression, scope));
	});
	return names;
}

/**
 * Detects if projections form an identity transformation over the source.
 * An identity projection is one where all projections are simple column references
 * that reference source attributes in order with no name changes.
 * This allows skipping the ProjectNode entirely for SELECT * queries.
 */
function isIdentityProjection(projections: Projection[], source: RelationalPlanNode): boolean {
	const sourceAttrs = source.getAttributes();

	// Must have same number of projections as source attributes
	if (projections.length !== sourceAttrs.length) {
		return false;
	}

	// A `with inverse` clause rides the ProjectNode's projections into the update
	// lineage — skipping the node would silently drop the authored puts (e.g.
	// `select code with inverse (code = upper(new.code)) from t`).
	if (projections.some(p => p.authoredInverse)) {
		return false;
	}

	// If the source exposes duplicate column names (e.g., a JOIN with same-named
	// columns on each side), a ProjectNode is required to disambiguate via
	// `name:N` suffixes — otherwise downstream row→object conversion would
	// collapse duplicate keys and silently drop columns.
	const seenNames = new Set<string>();
	for (const attr of sourceAttrs) {
		const lower = attr.name.toLowerCase();
		if (seenNames.has(lower)) {
			return false;
		}
		seenNames.add(lower);
	}

	for (let i = 0; i < projections.length; i++) {
		const proj = projections[i];
		const sourceAttr = sourceAttrs[i];

		// Must be a column reference
		if (!CapabilityDetectors.isColumnReference(proj.node)) {
			return false;
		}

		const colRef = proj.node;

		// Must reference the corresponding source attribute (preserves order)
		if (colRef.attributeId !== sourceAttr.id) {
			return false;
		}

		// Determine the effective output column name:
		// - If there's an explicit alias, use it
		// - Otherwise, use the column reference's name (from the SELECT expression)
		const effectiveOutputName = proj.alias || colRef.expression.name;

		// The effective output name must match the source attribute name
		// If they differ, we need a ProjectNode to rename the column
		if (effectiveOutputName.toLowerCase() !== sourceAttr.name.toLowerCase()) {
			return false;
		}
	}

	return true;
}
