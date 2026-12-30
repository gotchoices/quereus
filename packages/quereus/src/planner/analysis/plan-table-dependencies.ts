import type { BuildTimeDependencyTracker } from '../planning-context.js';
import type { PlanNode } from '../nodes/plan-node.js';
import { collectTableReferences } from './relation-key.js';

/**
 * Adds a `table` dependency for every table `optimized` reads, and a `vtab_module` one for
 * its module, to those recorded while the plan was built. The optimizer can introduce a
 * table the SQL never named (a materialized view that already holds the answer), and whoever
 * keeps the plan has to drop it when that table changes or its module is replaced.
 * Build-time dependencies stay, including tables the optimizer removed: a join eliminated
 * through a foreign key must re-plan when that key changes.
 */
export function recordTablesRead(optimized: PlanNode, dependencies: BuildTimeDependencyTracker): void {
	for (const { node } of collectTableReferences(optimized).values()) {
		const { schemaName, name, vtabModuleName } = node.tableSchema;
		dependencies.recordDependency({ type: 'table', schemaName, objectName: name }, node.tableSchema);
		dependencies.recordDependency({ type: 'vtab_module', objectName: vtabModuleName }, node.vtabModule);
	}
}
