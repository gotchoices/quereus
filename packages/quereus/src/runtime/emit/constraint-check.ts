import type { ConstraintCheckNode, NotNullDefaultPlan } from '../../planner/nodes/constraint-check-node.js';
import type { Instruction, RuntimeContext } from '../types.js';
import { asRun } from '../types.js';
import type { Row } from '../../common/types.js';
import type { EmissionContext } from '../emission-context.js';
import { emitPlanNode, emitCallFromPlan } from '../emitters.js';
import { StatusCode, type SqlValue, type OutputValue } from '../../common/types.js';
import { QuereusError, throwIfAborted } from '../../common/errors.js';
import { ConflictResolution } from '../../common/constants.js';
import { withAsyncRowContext, createRowSlot } from '../context-helpers.js';
import { composeCombinedDescriptor } from '../descriptor-helpers.js';
import { buildCellCoercion } from '../../types/validation.js';
import { stampMutationOrdinal } from '../mutation-ordinal.js';
import {
	buildConstraintMetadata,
	evaluateRowConstraints,
	type NotNullDefaultRuntime,
	type RowConstraintResult,
} from '../row-constraints.js';

/** A row kept back because its parent is missing from its own table, with its source ordinal. */
interface HeldRow {
	flatRow: Row;
	ordinal: number | undefined;
}

/** Judges one row; with `mayHold`, a row whose parent is missing comes back as `hold`. */
type JudgeRow = (flatRow: Row, mayHold: boolean) => Promise<RowConstraintResult>;

/**
 * Yield the source's rows that satisfy the constraints, holding back those whose parent
 * is missing from the table being written ({@link ConstraintCheck.selfReference} `retry`)
 * until the source has ended and every other row is written.
 *
 * The executor counts the rows it is handed, and a held row is not handed on as it is
 * read, so the source is stamped here with its own ordinals: otherwise the row after a held
 * one would read the same `mutation_ordinal()`.
 */
async function* admitWithRetry(
	rctx: RuntimeContext,
	source: AsyncIterable<Row>,
	judge: JudgeRow,
	onConflict: ConflictResolution | undefined,
): AsyncIterable<Row> {
	const held: HeldRow[] = [];
	for await (const flatRow of stampMutationOrdinal(rctx, source)) {
		const verdict = await judge(flatRow, true);
		if (verdict.hold) {
			held.push({ flatRow, ordinal: rctx.mutationOrdinal });
		} else if (!verdict.skip) {
			yield flatRow;
		}
	}

	const orphans = yield* admitHeldRows(rctx, held, judge);
	// Nothing was written since the pass that left these, so IGNORE need not judge them again.
	if (onConflict === ConflictResolution.IGNORE) return;
	for (const { flatRow } of orphans) {
		const verdict = await judge(flatRow, false);
		if (!verdict.skip) yield flatRow;
	}
}

/**
 * Judge the held rows again, pass after pass, until one admits none; returns the rows left,
 * in source order. The consumer writes each yielded row before pulling the next, so a row
 * sees the parents admitted before it in the same pass. Passes alternate direction, from the
 * last row first: a list with the children first takes one pass that way.
 *
 * NOTE: each pass admits at least every row whose parent is already stored, so the passes
 * number at most the depth of the held tree, plus one that admits none. If a deep tree in
 * scattered order ever shows up as slow, retry a row only once its parent's key is written.
 */
async function* admitHeldRows(rctx: RuntimeContext, held: HeldRow[], judge: JudgeRow): AsyncGenerator<Row, HeldRow[]> {
	let pending = held;
	let lastFirst = true;
	while (pending.length > 0) {
		const stillHeld: HeldRow[] = [];
		for (const row of lastFirst ? pending.slice().reverse() : pending) {
			throwIfAborted(rctx.signal);
			const verdict = await judge(row.flatRow, true);
			if (verdict.hold) {
				stillHeld.push(row);
			} else if (!verdict.skip) {
				// What reads the ordinal downstream (RETURNING, an insert fed by this one) gets
				// the row's own, not the count of rows handed on.
				rctx.mutationOrdinal = row.ordinal;
				yield row.flatRow;
			}
		}
		if (lastFirst) stillHeld.reverse();
		if (stillHeld.length === pending.length) break;
		pending = stillHeld;
		lastFirst = !lastFirst;
	}
	return pending;
}

export function emitConstraintCheck(plan: ConstraintCheckNode, ctx: EmissionContext): Instruction {
	// Get the table schema to access constraints
	const tableSchema = plan.table.tableSchema;

	// Use the pre-built flat row descriptor from the plan
	const flatRowDescriptor = plan.flatRowDescriptor;

	// Get mutation context from the plan (passed from DML builders)
	const mutationContextValues = plan.mutationContextValues;
	const contextAttributes = plan.contextAttributes;
	const contextDescriptor = plan.contextDescriptor;
	const stmtOR = plan.onConflict;

	// Emit mutation context value evaluators if present
	const contextEvaluatorInstructions: Instruction[] = [];
	if (mutationContextValues && contextAttributes) {
		for (const attr of contextAttributes) {
			const valueExpr = mutationContextValues.get(attr.name);
			if (!valueExpr) {
				// Invariant: the DML builders fill every declared context slot (a supplied
				// value expression, or a NULL literal for an omitted variable — see
				// planner/building/mutation-context.ts). Skipping one would shift every
				// later value out of alignment with contextDescriptor, so assert instead.
				throw new QuereusError(`Internal: no mutation context evaluator for '${attr.name}'`, StatusCode.INTERNAL);
			}
			contextEvaluatorInstructions.push(emitCallFromPlan(valueExpr, ctx));
		}
	}

	// Emit evaluator instructions for each pre-built constraint expression
	const checkEvaluators = plan.constraintChecks.map(check =>
		emitCallFromPlan(check.expression, ctx)
	);

	// Emit evaluators for NOT NULL DEFAULT substitution (used by REPLACE).
	const notNullDefaultPlans: ReadonlyArray<NotNullDefaultPlan> = plan.notNullDefaults ?? [];
	const notNullDefaultInstructions = notNullDefaultPlans.map(d => emitCallFromPlan(d.defaultNode, ctx));

	// How each substitution converts — the write path's own per-cell decision, from the
	// shared helper, applied to the DEFAULT expression (see NotNullDefaultRuntime.coerce).
	const notNullDefaultCoercions = notNullDefaultPlans.map(d => buildCellCoercion(
		d.defaultNode.getType().logicalType,
		tableSchema.columns[d.columnIndex].logicalType,
		tableSchema.columns[d.columnIndex].name,
	));

	const constraintMetadata = buildConstraintMetadata(
		plan.constraintChecks,
		tableSchema,
		flatRowDescriptor,
		contextDescriptor,
		checkEvaluators.map(instruction => instruction.run),
	);

	const scope = { operation: plan.operation, hasNewSection: Boolean(plan.newRowDescriptor) };
	const retriesMissingParents = constraintMetadata.some(metadata => metadata.selfReference === 'retry');

	async function* run(rctx: RuntimeContext, inputRows: AsyncIterable<Row>, ...evaluatorFunctions: Array<(ctx: RuntimeContext) => OutputValue>): AsyncIterable<Row> {
		if (!inputRows) {
			return;
		}

		// Split: first contextEvaluatorInstructions are context evaluators, then constraint
		// evaluators, then NOT NULL DEFAULT evaluators.
		const numContextEvaluators = contextEvaluatorInstructions.length;
		const numConstraintEvaluators = constraintMetadata.length;

		let contextRow: Row | undefined;
		let contextSlot: ReturnType<typeof createRowSlot> | undefined;

		if (numContextEvaluators > 0 && contextDescriptor) {
			const contextEvalFunctions = evaluatorFunctions.slice(0, numContextEvaluators);

			contextRow = [];
			for (const contextEvaluator of contextEvalFunctions) {
				// Resolve without a per-row microtask hop: `await` only when the
				// sub-program is genuinely a promise. See runtime/async-util.ts.
				const raw = contextEvaluator(rctx);
				const value = (raw instanceof Promise ? await raw : raw) as SqlValue;
				contextRow.push(value);
			}

			contextSlot = createRowSlot(rctx, contextDescriptor);
			contextSlot.set(contextRow);
		}

		const constraintEvalFunctions = evaluatorFunctions.slice(
			numContextEvaluators,
			numContextEvaluators + numConstraintEvaluators,
		);
		const defaultEvalFunctions = evaluatorFunctions.slice(numContextEvaluators + numConstraintEvaluators);

		const defaultsRuntime: NotNullDefaultRuntime[] = notNullDefaultPlans.map((d, i) => ({
			columnIndex: d.columnIndex,
			evaluator: defaultEvalFunctions[i],
			coerce: notNullDefaultCoercions[i],
		}));

		// Pre-compute the combined descriptor (constant across rows)
		// NOTE: once `contextRow` exists, the row getter below concatenates it onto every
		// visible row on each lookup. Mutation context attributes are now built from the
		// TABLE's declaration rather than the statement's `with context` clause
		// (planner/building/mutation-context.ts), so that concatenation applies to EVERY
		// write to a context-declaring table, not only the ones carrying an envelope.
		// Cheap at the declaration sizes seen so far; if a bulk envelope-less write into a
		// context-declaring table ever shows up as slow, hoist the concatenation to one
		// pre-sized array reused per row instead of spreading per lookup.
		const combinedDescriptor = contextDescriptor && contextRow
			? composeCombinedDescriptor(contextDescriptor, flatRowDescriptor)
			: flatRowDescriptor;

		const judge: JudgeRow = (flatRow, mayHold) => {
			// The row expressions see through `combinedDescriptor`. The getter is
			// called lazily per lookup, so evaluateRowConstraints can swap it mid-row:
			// after a REPLACE NOT NULL DEFAULT substitution, CHECK / FK must read
			// the row AS SUBSTITUTED. The row arrives already converted to declared
			// column types (the DML emitters convert the NEW section up front), so
			// no separate coerced view exists — the substituted row IS what flows
			// downstream.
			let visibleRow: Row = flatRow;

			return withAsyncRowContext(
				rctx,
				combinedDescriptor,
				() => contextRow ? [...contextRow, ...visibleRow] : visibleRow,
				() => evaluateRowConstraints(
					rctx,
					scope,
					tableSchema,
					flatRow,
					constraintMetadata,
					constraintEvalFunctions,
					stmtOR,
					defaultsRuntime,
					contextRow,
					row => { visibleRow = row; },
					mayHold,
				),
			);
		};

		try {
			if (retriesMissingParents) {
				yield* admitWithRetry(rctx, inputRows, judge, stmtOR);
				return;
			}
			for await (const inputRow of inputRows) {
				const evaluation = await judge(inputRow, false);
				if (evaluation.skip) continue;
				yield evaluation.replacedRow ?? inputRow;
			}
		} finally {
			if (contextSlot) {
				contextSlot.close();
			}
		}
	}

	// Emit the source instruction
	const sourceInstruction = emitPlanNode(plan.source, ctx);

	return {
		params: [sourceInstruction, ...contextEvaluatorInstructions, ...checkEvaluators, ...notNullDefaultInstructions],
		run: asRun(run),
		note: `constraintCheck(${plan.operation}, ${contextEvaluatorInstructions.length} ctx, ${plan.constraintChecks.length} checks, ${notNullDefaultInstructions.length} defaults)`
	};
}
