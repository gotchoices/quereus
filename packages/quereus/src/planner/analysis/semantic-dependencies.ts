/**
 * The functions, collations and logical types a plan's results depend on: what a stored
 * result was computed with, and so what it must be recomputed for when any of them
 * changes meaning. Collected in one walk so every consumer reads the same sets — the
 * replicable-derivation gate (`core/database-materialized-views-analysis.ts`) and the
 * derivation stamp (`schema/derivation-stamp.ts`).
 */

import { isScalarNode, type PlanNode, type ScalarPlanNode } from '../nodes/plan-node.js';
import type { FunctionSchema } from '../../schema/function.js';
import type { LogicalType } from '../../types/logical-type.js';
import type { TableSchema } from '../../schema/table.js';
import { uniqueEnforcementCollations } from '../../schema/unique-enforcement.js';
import { normalizeCollationName } from '../../util/comparison.js';

export interface SemanticDependencies {
	/** Every function schema a plan node calls (scalar, aggregate, table-valued), by
	 *  identity, in walk order. Window functions carry no schema on their nodes: they come
	 *  from a built-in-only registry. */
	readonly functions: ReadonlySet<FunctionSchema>;
	/** Every collation a scalar node's type resolves, as normalized names, in walk order. */
	readonly collations: ReadonlySet<string>;
	/** Every logical type a scalar node's type carries, by identity, in walk order. */
	readonly types: ReadonlySet<LogicalType>;
}

/**
 * Walks each of `roots` (pre-order, `getChildren()`) collecting its {@link SemanticDependencies}.
 * The structural `'functionSchema' in node` test covers every function-bearing node kind — scalar
 * call, aggregate call, table-valued call and reference — without per-type imports; every fold,
 * order and key site resolves its collation through some scalar node's type, so reading
 * `getType().collationName` on each scalar node reaches nested `COLLATE`, subquery / CTE / set-op
 * legs and comparison collations alike.
 *
 * Pass the built (pre-optimization) plan alongside the optimized one when the result must name
 * everything the stored rows were computed with: constant folding evaluates a deterministic call
 * on literals (`f(1)`, a zero-argument `f()`) at plan time and leaves only its value in the
 * optimized tree.
 */
export function collectSemanticDependencies(roots: readonly PlanNode[]): SemanticDependencies {
	const functions = new Set<FunctionSchema>();
	const collations = new Set<string>();
	const types = new Set<LogicalType>();
	const visited = new Set<PlanNode>();
	const walk = (node: PlanNode): void => {
		if (visited.has(node)) return;
		visited.add(node);
		if ('functionSchema' in node) {
			functions.add((node as unknown as { functionSchema: FunctionSchema }).functionSchema);
		}
		if (isScalarNode(node)) {
			const type = (node as ScalarPlanNode).getType();
			if (type.collationName !== undefined) collations.add(normalizeCollationName(type.collationName));
			types.add(type.logicalType as LogicalType);
		}
		for (const child of node.getChildren()) walk(child as unknown as PlanNode);
	};
	for (const root of roots) walk(root);
	return { functions, collations, types };
}

/**
 * The collations that govern a table's key identity without necessarily appearing on any body
 * scalar: its primary-key column collations and its declared secondary UNIQUE constraints'
 * per-column enforcement collations (an index-derived override resolved through
 * {@link uniqueEnforcementCollations}). Unset entries are omitted; names stay as declared.
 */
export function keyEnforcementCollations(table: TableSchema): string[] {
	const out: string[] = [];
	for (const pk of table.primaryKeyDefinition) {
		if (pk.collation !== undefined) out.push(pk.collation);
	}
	for (const uc of table.uniqueConstraints ?? []) {
		for (const collation of uniqueEnforcementCollations(table, uc)) {
			if (collation !== undefined) out.push(collation);
		}
	}
	return out;
}
