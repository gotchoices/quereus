import { QuereusError } from '../common/errors.js';
import { StatusCode, type OutputValue } from '../common/types.js';
import { isAsyncIterable } from './utils.js';

/**
 * One execution's work budget (`StatementOptions.workLimit`): how many rows it may process.
 * Shared by reference by every sub-program and parallel branch of the execution, so the limit
 * is the statement's, not each operator's. What counts: docs/runtime.md § Work limit.
 */
export interface WorkBudget {
	readonly limit: number;
	spent: number;
}

/** An execution processed more rows than its `workLimit` allows. */
export class WorkLimitError extends QuereusError {
	readonly limit: number;

	constructor(limit: number) {
		super(`Work limit exceeded: the statement processed more than ${limit} rows`, StatusCode.INTERRUPT);
		this.name = 'WorkLimitError';
		this.limit = limit;
		Object.setPrototypeOf(this, WorkLimitError.prototype);
	}
}

/** Checks `limit` as a work limit: a positive integer. */
export function assertWorkLimit(limit: number): void {
	if (!Number.isSafeInteger(limit) || limit <= 0) {
		throw new QuereusError(`workLimit must be a positive integer (got ${limit})`, StatusCode.MISUSE);
	}
}

/** The budget of one execution under `limit`; none when the caller set no limit. */
export function createWorkBudget(limit: number | undefined): WorkBudget | undefined {
	return limit === undefined ? undefined : { limit, spent: 0 };
}

/**
 * Counts `rows` against the budget, if there is one, and throws {@link WorkLimitError} once it is
 * overspent. {@link limitOutput} counts what every instruction yields; an operator calls this itself
 * for work that never becomes output: a loop that visits rows it has buffered more than once.
 */
export function spendWork(budget: WorkBudget | undefined, rows: number): void {
	if (!budget) return;
	budget.spent += rows;
	if (budget.spent > budget.limit) throw new WorkLimitError(budget.limit);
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
