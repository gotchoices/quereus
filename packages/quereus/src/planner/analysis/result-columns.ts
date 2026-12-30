/**
 * Result-column analysis: for every table reference in a logical plan, the table columns
 * the statement's result can depend on. Backs `TableWatch.columns` (docs/change-scope.md
 * § `columns` semantics).
 *
 * Not the question `required-columns.ts` answers. That one asks what a scan must fill
 * so every expression the finished plan *evaluates* has its input; an unused projection
 * is still evaluated, so its inputs count there. Here they do not.
 *
 * A top-down walk pushes *demand* — output column positions of a relation — from the
 * statement's result towards the tables. An operator not modelled in `visitRelation` demands
 * every column of its relational inputs and counts every expression it holds, which is
 * what keeps the analysis sound when an operator is added without updating this file.
 *
 * A column reference that none of its operator's own inputs publishes (a correlated
 * reference, or an id an optimizer rewrite left pointing deeper) is demanded of every
 * relation that publishes the id, so an unresolved reference widens, never narrows.
 */
import type { PlanNode, RelationalPlanNode } from '../nodes/plan-node.js';
import { isRelationalNode } from '../nodes/plan-node.js';
import { PlanNodeCharacteristics } from '../framework/characteristics.js';
import { ColumnReferenceNode, TableReferenceNode } from '../nodes/reference.js';
import { ProjectNode } from '../nodes/project-node.js';
import { FilterNode } from '../nodes/filter.js';
import { SortNode } from '../nodes/sort.js';
import { LimitOffsetNode } from '../nodes/limit-offset.js';
import { AliasNode } from '../nodes/alias-node.js';
import { AssertedKeysNode } from '../nodes/asserted-keys-node.js';
import { RetrieveNode } from '../nodes/retrieve-node.js';
import { WindowNode } from '../nodes/window-node.js';
import { AggregateNode } from '../nodes/aggregate-node.js';
import { JoinNode } from '../nodes/join-node.js';
import { SetOperationNode } from '../nodes/set-operation-node.js';
import { CTENode } from '../nodes/cte-node.js';
import { CTEReferenceNode } from '../nodes/cte-reference-node.js';
import { ExistsNode } from '../nodes/subquery.js';
import { ReturningNode } from '../nodes/returning-node.js';
import { ConstraintCheckNode } from '../nodes/constraint-check-node.js';
import { DmlExecutorNode } from '../nodes/dml-executor-node.js';
import { UpdateNode } from '../nodes/update-node.js';
import { DeleteNode } from '../nodes/delete-node.js';

/**
 * Column positions of each table reference the result depends on. A reached table needed
 * for its rows only maps to an empty set; a table reference the walk never reaches is
 * absent.
 *
 * `outputIsResult` false is for a write site, whose root emits the row it stores: nobody
 * is served that row, so neither its columns nor an expression naming them (a CHECK over
 * the new row) is a read of the target table.
 */
export function computeResultColumns(root: PlanNode, outputIsResult = true): Map<TableReferenceNode, ReadonlySet<number>> {
	return new ResultColumnWalk().run(root, outputIsResult);
}

class ResultColumnWalk {
	private readonly demanded = new Map<RelationalPlanNode, Set<number>>();
	private readonly unresolvedIds = new Set<number>();
	/** Attribute ids of the row a write site stores; empty when the root's output is the result. */
	private storedRowIds: ReadonlySet<number> = new Set();
	private readonly pending = new Set<RelationalPlanNode>();

	run(root: PlanNode, outputIsResult: boolean): Map<TableReferenceNode, ReadonlySet<number>> {
		if (!isRelationalNode(root)) {
			this.countExpression(root, []);
		} else if (outputIsResult) {
			this.demandAll(root);
		} else {
			this.storedRowIds = new Set(root.getAttributeIndex().keys());
			this.demand(root, []);
		}
		this.drain();

		const result = new Map<TableReferenceNode, ReadonlySet<number>>();
		for (const [node, columns] of this.demanded) {
			if (node instanceof TableReferenceNode) result.set(node, columns);
		}
		return result;
	}

	private drain(): void {
		while (this.pending.size > 0) {
			const [node] = this.pending;
			this.pending.delete(node);
			this.visitRelation(node, this.demanded.get(node)!);
		}
	}

	/** Record that `positions` of `node` are needed, and queue it when that is news. */
	private demand(node: RelationalPlanNode, positions: Iterable<number>): void {
		let have = this.demanded.get(node);
		let grew = false;
		if (!have) {
			have = this.unresolvedPositions(node);
			this.demanded.set(node, have);
			grew = true;
		}
		for (const position of positions) {
			if (!have.has(position)) {
				have.add(position);
				grew = true;
			}
		}
		if (grew) this.pending.add(node);
	}

	private unresolvedPositions(node: RelationalPlanNode): Set<number> {
		const positions = new Set<number>();
		for (const id of this.unresolvedIds) {
			const index = node.getAttributeIndex().get(id);
			if (index !== undefined) positions.add(index);
		}
		return positions;
	}

	private demandAll(node: RelationalPlanNode): void {
		this.demand(node, node.getAttributes().keys());
	}

	/**
	 * Demand everything `node`, an expression held by an operator reading `inputs`, reads.
	 * Not memoized by node: a decorrelated subquery shares one expression node between a
	 * group key and a join condition, and each operator must resolve it against its own inputs.
	 */
	private countExpression(node: PlanNode, inputs: readonly RelationalPlanNode[]): void {
		if (node instanceof ColumnReferenceNode) {
			this.demandId(node.attributeId, inputs);
			return;
		}
		for (const child of node.getChildren()) {
			if (!isRelationalNode(child)) this.countExpression(child, inputs);
			else if (node instanceof ExistsNode) this.demand(child, []);
			else this.demandAll(child);
		}
	}

	private demandId(id: number, inputs: readonly RelationalPlanNode[]): void {
		if (this.storedRowIds.has(id)) return;
		let resolved = false;
		for (const input of inputs) {
			const index = input.getAttributeIndex().get(id);
			if (index === undefined) continue;
			this.demand(input, [index]);
			resolved = true;
		}
		if (resolved || this.unresolvedIds.has(id)) return;
		this.unresolvedIds.add(id);
		for (const node of [...this.demanded.keys()]) {
			const index = node.getAttributeIndex().get(id);
			if (index !== undefined) this.demand(node, [index]);
		}
	}

	private visitRelation(node: RelationalPlanNode, demanded: ReadonlySet<number>): void {
		if (node instanceof TableReferenceNode) return;

		// Operators that emit their input's columns at the same positions.
		if (node instanceof FilterNode || node instanceof SortNode || node instanceof LimitOffsetNode
			|| node instanceof AliasNode || node instanceof AssertedKeysNode || node instanceof RetrieveNode
			|| node instanceof CTENode || node instanceof CTEReferenceNode
			|| node instanceof ConstraintCheckNode || node instanceof DmlExecutorNode) {
			this.demand(node.source, demanded);
			this.countHeldExpressions(node, [node.source]);
			return;
		}
		if (node instanceof ProjectNode || node instanceof ReturningNode) {
			const source = node instanceof ProjectNode ? node.source : node.executor;
			this.demand(source, []);
			node.projections.forEach((projection, i) => {
				if (demanded.has(i) || PlanNodeCharacteristics.subtreeHasSideEffects(projection.node)) {
					this.countExpression(projection.node, [source]);
				}
			});
			return;
		}
		if (node instanceof AggregateNode) {
			this.demand(node.source, []);
			for (const key of node.groupBy) this.countExpression(key, [node.source]);
			node.aggregates.forEach((aggregate, i) => {
				if (demanded.has(node.groupBy.length + i) || PlanNodeCharacteristics.subtreeHasSideEffects(aggregate.expression)) {
					this.countExpression(aggregate.expression, [node.source]);
				}
			});
			return;
		}
		if (node instanceof WindowNode) {
			// source columns ++ one column per function; partition, order and arguments always count.
			const sourceCount = node.source.getAttributes().length;
			this.demand(node.source, [...demanded].filter(i => i < sourceCount));
			this.countHeldExpressions(node, [node.source]);
			return;
		}
		if (node instanceof JoinNode) {
			// left ++ right ++ existence flags (left alone for semi/anti). A flag depends on the
			// condition, which always counts.
			const leftCount = node.left.getAttributes().length;
			const rightCount = node.joinType === 'semi' || node.joinType === 'anti' ? 0 : node.right.getAttributes().length;
			this.demand(node.left, [...demanded].filter(i => i < leftCount));
			this.demand(node.right, [...demanded].filter(i => i >= leftCount && i < leftCount + rightCount).map(i => i - leftCount));
			this.countHeldExpressions(node, [node.left, node.right]);
			return;
		}
		if (node instanceof SetOperationNode && node.op === 'unionAll' && !node.hasSurfacedFlags) {
			this.demand(node.left, demanded);
			this.demand(node.right, demanded);
			return;
		}
		if (node instanceof UpdateNode || node instanceof DeleteNode) {
			// old row ++ new row, each in the source's column order. An insert is not modelled:
			// it stores every column of its source, which is the default below.
			const columnCount = node.table.tableSchema.columns.length;
			this.demand(node.source, [...demanded].map(i => i % columnCount));
			this.countHeldExpressions(node, [node.source]);
			return;
		}
		const inputs = node.getChildren().filter(isRelationalNode);
		for (const input of inputs) this.demandAll(input);
		this.countHeldExpressions(node, inputs);
	}

	private countHeldExpressions(node: PlanNode, inputs: readonly RelationalPlanNode[]): void {
		for (const child of node.getChildren()) {
			if (!isRelationalNode(child)) this.countExpression(child, inputs);
		}
	}
}
