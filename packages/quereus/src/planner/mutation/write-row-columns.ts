import type * as AST from '../../parser/ast.js';

/**
 * The lowercased set of **write-row** column names an expression references — the
 * columns that must resolve against the row being written for the expression to be
 * evaluable there. Two reference classes count:
 *  - any `NEW.*` / `OLD.*`-qualified column **anywhere** (including nested in a
 *    subquery): the correlated write-row side of a set-level count subquery, a child-FK
 *    `EXISTS`, a parent-FK `NOT EXISTS` (+ its UPDATE short-circuit guard), or a
 *    row-derived surrogate default's lookup predicate;
 *  - any **bare** (unqualified) column **not** inside a subquery: a row-local CHECK
 *    rewritten to bare basis terms (`rewriteToBasisTerms`), whose bare top-level ref is a
 *    write-row ref.
 * Subquery-internal bare / alias-qualified refs (the count subquery's `_u.docKey`, an FK
 * child/parent alias) are assumed to resolve against the subquery's own FROM, not the
 * write row, so they are ignored.
 *
 * The walk **under-collects** a *correlated* bare write-row ref nested inside a subquery,
 * because it cannot tell one from a FROM-resolved alias without a scope. That is why
 * `constraintsForOp` (`planner/building/view-mutation-builder.ts`) reaches this walk only
 * as a fallback, for a constraint whose relation-qualified `referencedWriteRowRelations`
 * could not be resolved (an EAV-pivot / opaque slot), and prefers the prover-supplied
 * `referencedWriteRowColumns` when it has them — the prover does not forbid a subquery in
 * a row-local CHECK. The subquery-free assumption therefore only matters for that FK /
 * set-level fallback, whose bare-in-subquery refs are genuine aliases.
 *
 * It does not bite the row-derived-surrogate consumers (`validatePrimaryAdvertisement` in
 * `schema/lens-compiler.ts`): a row-derived default's refs are `new.`-qualified or
 * top-level bare, both of which the walk collects.
 */
export function writeRowColumns(expr: AST.Expression): Set<string> {
	const cols = new Set<string>();
	collectWriteRowColumns(expr, false, cols);
	return cols;
}

/** Walk an expression collecting write-row column names (see {@link writeRowColumns}). */
function collectWriteRowColumns(expr: AST.Expression, insideSubquery: boolean, cols: Set<string>): void {
	switch (expr.type) {
		case 'column': {
			const qualifier = expr.table?.toLowerCase();
			if (qualifier === 'new' || qualifier === 'old') {
				cols.add(expr.name.toLowerCase());
			} else if (!insideSubquery && !expr.table && !expr.schema) {
				cols.add(expr.name.toLowerCase());
			}
			return;
		}
		case 'binary':
			collectWriteRowColumns(expr.left, insideSubquery, cols);
			collectWriteRowColumns(expr.right, insideSubquery, cols);
			return;
		case 'unary':
		case 'cast':
		case 'collate':
			collectWriteRowColumns(expr.expr, insideSubquery, cols);
			return;
		case 'function':
			expr.args.forEach(a => collectWriteRowColumns(a, insideSubquery, cols));
			return;
		case 'between':
			collectWriteRowColumns(expr.expr, insideSubquery, cols);
			collectWriteRowColumns(expr.lower, insideSubquery, cols);
			collectWriteRowColumns(expr.upper, insideSubquery, cols);
			return;
		case 'case':
			if (expr.baseExpr) collectWriteRowColumns(expr.baseExpr, insideSubquery, cols);
			expr.whenThenClauses.forEach(w => {
				collectWriteRowColumns(w.when, insideSubquery, cols);
				collectWriteRowColumns(w.then, insideSubquery, cols);
			});
			if (expr.elseExpr) collectWriteRowColumns(expr.elseExpr, insideSubquery, cols);
			return;
		case 'in':
			collectWriteRowColumns(expr.expr, insideSubquery, cols);
			if (expr.values) expr.values.forEach(v => collectWriteRowColumns(v, insideSubquery, cols));
			if (expr.subquery) collectQueryWriteRowColumns(expr.subquery, cols);
			return;
		case 'subquery':
			collectQueryWriteRowColumns(expr.query, cols);
			return;
		case 'exists':
			collectQueryWriteRowColumns(expr.subquery, cols);
			return;
		default:
			// literal / identifier / parameter / windowFunction / functionSource — no
			// write-row column ref to collect.
			return;
	}
}

/**
 * Descend into a subquery operand collecting only its `NEW.*` / `OLD.*`-qualified
 * (correlated write-row) refs — bare / alias-qualified refs resolve against the
 * subquery's own FROM and are skipped (`insideSubquery = true`).
 */
function collectQueryWriteRowColumns(query: AST.QueryExpr, cols: Set<string>): void {
	if (query.type === 'select') {
		for (const rc of query.columns) {
			if (rc.type !== 'all') collectWriteRowColumns(rc.expr, true, cols);
		}
		if (query.from) query.from.forEach(fc => collectFromWriteRowColumns(fc, cols));
		if (query.where) collectWriteRowColumns(query.where, true, cols);
		if (query.groupBy) query.groupBy.forEach(e => collectWriteRowColumns(e, true, cols));
		if (query.having) collectWriteRowColumns(query.having, true, cols);
		if (query.orderBy) query.orderBy.forEach(ob => collectWriteRowColumns(ob.expr, true, cols));
		if (query.limit) collectWriteRowColumns(query.limit, true, cols);
		if (query.offset) collectWriteRowColumns(query.offset, true, cols);
		if (query.compound) collectQueryWriteRowColumns(query.compound.select, cols);
		if (query.union) collectQueryWriteRowColumns(query.union, cols);
		return;
	}
	if (query.type === 'values') {
		query.values.forEach(row => row.forEach(e => collectWriteRowColumns(e, true, cols)));
	}
	// An INSERT/UPDATE/DELETE … RETURNING subquery: lens collectors never synthesize one,
	// so there is nothing to collect.
}

/** Collect write-row refs in a subquery's FROM (join conditions, TVF args, nested subqueries). */
function collectFromWriteRowColumns(fc: AST.FromClause, cols: Set<string>): void {
	switch (fc.type) {
		case 'table':
			return;
		case 'join':
			collectFromWriteRowColumns(fc.left, cols);
			collectFromWriteRowColumns(fc.right, cols);
			if (fc.condition) collectWriteRowColumns(fc.condition, true, cols);
			return;
		case 'functionSource':
			fc.args.forEach(a => collectWriteRowColumns(a, true, cols));
			return;
		case 'subquerySource':
			collectQueryWriteRowColumns(fc.subquery, cols);
			return;
	}
}
