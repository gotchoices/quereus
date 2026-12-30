import type { PlanNode } from '../nodes/plan-node.js';
import type * as AST from '../../parser/ast.js';
import { QuereusError } from '../../common/errors.js';
import { StatusCode } from '../../common/types.js';
import { BaseScope } from './base.js';
import { Ambiguous, type Scope } from './scope.js';

/**
 * Sits between a compound's output columns and the statement's scope while the compound's
 * trailing `order by` / `limit` / `offset` are planned. Parameters and table-qualified
 * columns of an enclosing query pass through; a column name without a table is refused.
 *
 * Two reasons for the refusal. `order by target`, with `target` a column of the enclosing
 * query, would silently sort by a constant. And the walkers over the parsed statement
 * (`planner/mutation/scope-transform.ts`, `schema/expr-scope/walk.ts`, the column rename)
 * read these clauses as if they saw the first operand's tables, so they could take a bare
 * outer name for a local one.
 *
 * It throws rather than answering "not found" so that the message can say what to write.
 * That is safe only because it is the last scope asked: every scope below it (including
 * those of a subquery inside these clauses) has already missed.
 */
export class CompoundTailScope extends BaseScope {
	constructor(public readonly parent: Scope) {
		super();
	}

	resolveSymbol(symbolKey: string, expression: AST.Expression): PlanNode | typeof Ambiguous | undefined {
		if (isUnqualifiedName(expression)) {
			throw new QuereusError(
				`Column not found: ${expression.name}. The trailing ORDER BY, LIMIT and OFFSET of a compound query see only its output columns; write a column of an enclosing query with its table name`,
				StatusCode.ERROR,
				undefined,
				expression.loc?.start.line,
				expression.loc?.start.column,
			);
		}
		return this.parent.resolveSymbol(symbolKey, expression);
	}
}

/** Judged on the expression, not the symbol key: a quoted column name may itself contain a `.`. */
function isUnqualifiedName(expression: AST.Expression): expression is AST.ColumnExpr | AST.IdentifierExpr {
	switch (expression.type) {
		case 'column': return !expression.table;
		case 'identifier': return !expression.schema;
		default: return false;
	}
}
