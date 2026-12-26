import { QuereusError } from '../common/errors.js';
import { StatusCode, type OutputValue } from '../common/types.js';
import { isAsyncIterable } from './utils.js';

/**
 * One execution's work budget (`StatementOptions.workLimit`): how many rows its operators may
 * produce between them. Shared by reference by every sub-program and parallel branch of the
 * execution, so the limit is the statement's, not each operator's.
 */
export interface WorkBudget {
	readonly limit: number;
	produced: number;
}

/** An execution produced more rows across its operators than its `workLimit` allows. */
export class WorkLimitError extends QuereusError {
	readonly limit: number;

	constructor(limit: number) {
		super(`Work limit exceeded: the statement's operators produced more than ${limit} rows`, StatusCode.INTERRUPT);
		this.name = 'WorkLimitError';
		this.limit = limit;
		Object.setPrototypeOf(this, WorkLimitError.prototype);
	}
}

const LIMITED_ITERABLE = Symbol('quereus.workLimited');

/**
 * Counts what one instruction produced against the budget, and throws {@link WorkLimitError}
 * at the first row past it. A row stream is counted as it yields, so a statement stops at the
 * limit, mid-scan or mid-aggregate, without anyone pulling a result row; a materialized row
 * list counts its length. Scalar values are not counted: each comes from a row some operator
 * already counted. A stream already counted (passed through unchanged) is not counted twice.
 */
export function limitOutput(budget: WorkBudget, value: OutputValue): OutputValue {
	if (isAsyncIterable(value)) {
		if ((value as unknown as Record<symbol, unknown>)[LIMITED_ITERABLE] === budget) return value;
		const source = value;
		const counted = (async function* () {
			for await (const item of source) {
				spend(budget, 1);
				yield item;
			}
		})();
		(counted as unknown as Record<symbol, unknown>)[LIMITED_ITERABLE] = budget;
		return counted;
	}
	if (Array.isArray(value)) spend(budget, value.length);
	return value;
}

/** Checks `limit` as a work limit: a positive integer. */
export function assertWorkLimit(limit: number): void {
	if (!Number.isSafeInteger(limit) || limit <= 0) {
		throw new QuereusError(`workLimit must be a positive integer (got ${limit})`, StatusCode.MISUSE);
	}
}

function spend(budget: WorkBudget, rows: number): void {
	budget.produced += rows;
	if (budget.produced > budget.limit) throw new WorkLimitError(budget.limit);
}
