import { QuereusError } from '../common/errors.js';
import { StatusCode, type OutputValue } from '../common/types.js';
import { isAsyncIterable } from './utils.js';

/**
 * One statement's work budget (`StatementOptions.workLimit`): how many rows it may process.
 * Shared by reference by every sub-program and parallel branch of the statement, and by every
 * statement the engine runs on its behalf (`Database._statementWorkBudget`), so the limit is the
 * statement's, not each operator's. What counts: docs/runtime-work-limit.md.
 */
export interface WorkBudget {
	readonly limit: number;
	spent: number;
	/** A savepoint that undoes the statement's writes is open: see `Database._openWorkLimitSavepoint`. */
	undoable?: boolean;
}

/** A statement processed more rows than its `workLimit` allows. For `cause`, see {@link asOverrun}. */
export class WorkLimitError extends QuereusError {
	readonly limit: number;

	constructor(limit: number, cause?: Error) {
		const overrun = `Work limit exceeded: the statement processed more than ${limit} rows`;
		super(cause ? `${overrun}: ${cause.message}` : overrun, StatusCode.INTERRUPT, cause);
		this.name = 'WorkLimitError';
		this.limit = limit;
		Object.setPrototypeOf(this, WorkLimitError.prototype);
	}
}

/** Checks `limit` as a work limit: absent, or a positive integer. */
export function assertWorkLimit(limit: number | undefined): void {
	if (limit === undefined) return;
	if (!Number.isSafeInteger(limit) || limit <= 0) {
		throw new QuereusError(`workLimit must be a positive integer (got ${limit})`, StatusCode.MISUSE);
	}
}

/** The budget of one statement under `limit`; none when the caller set no limit. */
export function createWorkBudget(limit: number | undefined): WorkBudget | undefined {
	return limit === undefined ? undefined : { limit, spent: 0 };
}

/** Whether the statement has passed its limit, and so has to fail whatever error it reports. */
export function isOverspent(budget: WorkBudget): boolean {
	return budget.spent > budget.limit;
}

/**
 * What a statement run under `budget` reports for `error`. Once the budget is overspent that is
 * always a {@link WorkLimitError}: a step that wraps the errors of the SQL it runs (`apply schema`)
 * would otherwise hide why it stopped. The wrapped text stays in the message, since it can say
 * more than the overrun does (that a schema could not be restored).
 */
export function asOverrun(budget: WorkBudget | undefined, error: unknown): unknown {
	if (!budget || !isOverspent(budget) || error instanceof WorkLimitError) return error;
	return new WorkLimitError(budget.limit, error instanceof Error ? error : new Error(String(error)));
}

/**
 * Counts `rows` against the budget, if there is one, and throws {@link WorkLimitError} once it is
 * overspent. {@link limitOutput} counts what every instruction yields; an operator calls this itself
 * for work that never becomes output: a loop that visits rows it has buffered more than once.
 *
 * `spent` never goes down, so code that catches the error cannot hide the overrun: the next row
 * counted throws again. `execution_trace()` and `row_trace()` rely on this. They catch whatever
 * the traced statement throws and then yield rows of their own.
 */
export function spendWork(budget: WorkBudget | undefined, rows: number): void {
	if (!budget) return;
	budget.spent += rows;
	if (isOverspent(budget)) throw new WorkLimitError(budget.limit);
}

const LIMITED_ITERABLE = Symbol('quereus.workLimited');

/**
 * Counts the rows one instruction yields against the budget, as it yields them, so a statement
 * stops at the limit, mid-scan or mid-aggregate, without anyone pulling a result row. Any other
 * output is a scalar and is not counted, a JSON array included: it comes from a row some operator
 * already counted. A stream already counted (passed through unchanged) is not counted twice.
 */
export function limitOutput(budget: WorkBudget, value: OutputValue): OutputValue {
	if (!isAsyncIterable(value)) return value;
	if ((value as unknown as Record<symbol, unknown>)[LIMITED_ITERABLE] === budget) return value;
	const source = value;
	const counted = (async function* () {
		for await (const item of source) {
			spendWork(budget, 1);
			yield item;
		}
	})();
	(counted as unknown as Record<symbol, unknown>)[LIMITED_ITERABLE] = budget;
	return counted;
}
