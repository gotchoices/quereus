import { Ambiguous } from './scope.js';
import type { Scope } from './scope.js';
import { BaseScope } from './base.js';
import type { PlanNode } from '../nodes/plan-node.js';
import { ColumnReferenceNode } from '../nodes/reference.js';
import type * as AST from '../../parser/ast.js';

/**
 * The scope of a FROM source as seen from above an outer join that null-extends it
 * (the right side of `left join`, the left of `right join`, both of `full join`).
 *
 * A column reference takes its type when it is built, from the source's own scope, where
 * a column can be NOT NULL. Above the join every such column is NULL on an unmatched row,
 * so a reference resolved here is rebuilt with its type widened to nullable — the same
 * widening the join applies to its output attributes. The attribute id and column index
 * are kept: runtime resolution is by attribute id. Anything that is not a column reference
 * passes through unchanged.
 *
 * Only the join's output scope wraps a side: its ON / USING condition (and a LATERAL right
 * side) sees each side's real rows, so it resolves through the unwrapped scopes.
 */
export class NullSupplyingScope extends BaseScope {
	constructor(
		public readonly inner: Scope,
	) {
		super();
	}

	resolveSymbol(symbolKey: string, expression: AST.Expression): PlanNode | typeof Ambiguous | undefined {
		const result = this.inner.resolveSymbol(symbolKey, expression);
		if (result === Ambiguous || !(result instanceof ColumnReferenceNode) || result.columnType.nullable) {
			return result;
		}
		return new ColumnReferenceNode(
			result.scope,
			result.expression,
			{ ...result.columnType, nullable: true },
			result.attributeId,
			result.columnIndex,
		);
	}
}
