/**
 * Runtime-based expression evaluator for constant folding
 *
 * This module provides evaluation of constant expressions using the existing runtime
 * through a mini-scheduler, avoiding the need for a separate expression interpreter.
 */

import type { WorkBudget } from '../../runtime/work-limit.js';
import type { MaybePromise, OutputValue, Row } from '../../common/types.js';
import { QuereusError } from '../../common/errors.js';
import { StatusCode } from '../../common/types.js';
import type { Database } from '../../core/database.js';
import { emitPlanNode } from '../../runtime/emitters.js';
import { EmissionContext } from '../../runtime/emission-context.js';
import { Scheduler } from '../../runtime/scheduler.js';
import type { RuntimeContext } from '../../runtime/types.js';
import { createStrictRowContextMap, wrapTableContextsStrict } from '../../runtime/strict-fork.js';
import { isAsyncIterable } from '../../runtime/utils.js';
import { createLogger } from '../../common/logger.js';
import { PlanNode, type Attribute } from '../nodes/plan-node.js';
import { TableLiteralNode } from '../nodes/values-node.js';
import type { RelationType } from '../../common/datatype.js';

const log = createLogger('optimizer:folding:eval');

/**
 * Create an expression evaluator that uses the runtime to evaluate constant expressions
 */
export function createRuntimeExpressionEvaluator(db: Database): (expr: PlanNode) => MaybePromise<OutputValue> {
	return function evaluateExpression(expr: PlanNode): MaybePromise<OutputValue> {
		log('Evaluating constant expression: %s', expr.nodeType);

		try {
			// Create temporary emission context
			const emissionCtx = new EmissionContext(db);

			// Emit the expression to an instruction
			const instruction = emitPlanNode(expr, emissionCtx);

			// Create a scheduler to execute the instruction
			const scheduler = new Scheduler(instruction);

			// Create minimal runtime context for evaluation
			// No row context is needed since we only evaluate constant expressions
			const runtimeCtx: RuntimeContext = {
				db,
				stmt: undefined,
				params: {}, // No parameters needed for constants
				context: createStrictRowContextMap(), // No row context needed
				tableContexts: wrapTableContextsStrict(new Map()), // No table contexts needed for constants
				enableMetrics: false
			};

			// Execute and get the result
			const result = scheduler.run(runtimeCtx);

			// Ensure result is a valid OutputValue
			if (result === undefined) {
				throw new QuereusError('Expression evaluation returned undefined');
			}

			log('Expression evaluated to: %s', result);
			return result as MaybePromise<OutputValue>;

		} catch (error) {
			log('Failed to evaluate expression %s: %s', expr.nodeType, error);
			throw new QuereusError('Expression evaluation failed', StatusCode.ERROR, error instanceof Error ? error : undefined);
		}
	};
}

/**
 * A constant relation folded at plan time, evaluated at run time: the first iteration that runs
 * to the end caches its rows, and every later one reads the cache. Until then each iteration runs
 * the folded subtree itself and yields each row as it is produced, so a consumer that stops early
 * (a `limit`, a work limit, an error) stops the evaluation with it instead of waiting for every
 * row to be collected. Read through {@link BudgetedRows.iterateUnder}, the evaluation counts its
 * own operators' rows against the reading execution's work budget (runtime/work-limit.ts).
 */
class MaterializingAsyncIterable implements AsyncIterable<Row>, BudgetedRows {
	private cached: Row[] | null = null;

	constructor(private readonly createSource: (budget: WorkBudget | undefined) => OutputValue) {}

	[Symbol.asyncIterator](): AsyncIterator<Row> {
		return this.iterateUnder(undefined)[Symbol.asyncIterator]();
	}

	iterateUnder(budget: WorkBudget | undefined): AsyncIterable<Row> {
		return this.cached ? arrayRows(this.cached) : this.evaluate(budget);
	}

	private async *evaluate(budget: WorkBudget | undefined): AsyncGenerator<Row> {
		let source = this.createSource(budget);
		if (source instanceof Promise) source = await source;
		if (!isAsyncIterable<Row>(source)) {
			throw new QuereusError('Relational evaluation did not produce an async iterable');
		}
		const rows: Row[] = [];
		for await (const row of source) {
			rows.push(row);
			yield row;
		}
		this.cached ??= rows;
	}
}

/** Rows a table literal can read under the reading execution's work budget. */
export interface BudgetedRows {
	iterateUnder(budget: WorkBudget | undefined): AsyncIterable<Row>;
}

export function isBudgetedRows(rows: unknown): rows is BudgetedRows {
	return rows instanceof MaterializingAsyncIterable;
}

async function* arrayRows(rows: readonly Row[]): AsyncGenerator<Row> {
	yield* rows;
}

/**
 * Create a relational evaluator that replaces constant relational subtrees
 * with TableLiteralNodes using deferred materialization.
 */
export function createRuntimeRelationalEvaluator(db: Database): (node: PlanNode) => PlanNode {
	return function evaluateRelation(node: PlanNode): PlanNode {
		log('Evaluating relational constant: %s', node.nodeType);

		try {
			// Emit the relational subtree to an instruction tree
			const emissionCtx = new EmissionContext(db);
			const instruction = emitPlanNode(node, emissionCtx);
			const scheduler = new Scheduler(instruction);

			// Create a self-materializing async iterable
			const iterable = new MaterializingAsyncIterable((budget) => {
				const runtimeCtx: RuntimeContext = {
					db,
					stmt: undefined,
					params: {},
					context: createStrictRowContextMap(),
					tableContexts: wrapTableContextsStrict(new Map()),
					enableMetrics: false,
					workBudget: budget,
				};
				return scheduler.run(runtimeCtx);
			});

			// Preserve the original node's type and attributes
			const relType = node.getType() as RelationType;
			const relNode = node as PlanNode & { getAttributes(): readonly Attribute[]; estimatedRows?: number };
			const originalAttrs: Attribute[] = [...relNode.getAttributes()];

			const replacement = new TableLiteralNode(
				node.scope,
				iterable,
				relNode.estimatedRows,
				relType,
				originalAttrs
			);

			log('Replaced relational node %s with TableLiteralNode', node.id);
			return replacement;

		} catch (error) {
			log('Failed to evaluate relational node %s: %s', node.nodeType, error);
			throw new QuereusError('Relational evaluation failed', StatusCode.ERROR, error instanceof Error ? error : undefined);
		}
	};
}
