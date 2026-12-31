import { QuereusError } from '../common/errors.js';
import type { OutputValue, Row } from '../common/types.js';
import { closeIterator } from './async-util.js';
import type { RuntimeContext } from './types.js';
import { getAsyncIterator, isAsyncIterable } from './utils.js';

/** What the evaluation of a folded relation takes from the execution that reads it. */
export type FoldedReader = Pick<RuntimeContext, 'workBudget' | 'foldedEvaluations'>;

/**
 * A constant relation the optimizer folded, evaluated at run time when it is first read
 * (docs/optimizer-const.md § Folding relational constants). The rows of the first evaluation to
 * finish answer every later read, in this execution or another.
 */
export class FoldedRelation implements AsyncIterable<Row> {
	/** Only the rows: the evaluation itself would hold the context of the execution that ran it. */
	private finished: readonly Row[] | undefined;

	constructor(private readonly evaluate: (reader: FoldedReader) => OutputValue) {}

	[Symbol.asyncIterator](): AsyncIterator<Row> {
		return this.read({});
	}

	/** The rows, any evaluation they still need counting against the reader's work budget. */
	read(reader: FoldedReader): AsyncIterableIterator<Row> {
		if (this.finished) return replay(this.finished);
		const shared = reader.foldedEvaluations;
		if (!shared) return this.readAlone(reader);
		let evaluation = shared.get(this);
		if (!evaluation) {
			evaluation = this.begin(reader);
			shared.set(this, evaluation);
		}
		return evaluation.read();
	}

	/** One read that nothing else can resume or close, so it closes its evaluation itself. */
	private async *readAlone(reader: FoldedReader): AsyncGenerator<Row> {
		const evaluation = this.begin(reader);
		try {
			yield* evaluation.read();
		} finally {
			await evaluation.close();
		}
	}

	private begin(reader: FoldedReader): FoldedEvaluation {
		return new FoldedEvaluation(() => this.evaluate(reader), rows => { this.finished ??= rows; });
	}
}

/** An iterator rather than a generator: a folded relation is often read once per outer row. */
function replay(rows: readonly Row[]): AsyncIterableIterator<Row> {
	let index = 0;
	return {
		next: async () => index < rows.length
			? { value: rows[index++], done: false }
			: { value: undefined, done: true },
		[Symbol.asyncIterator]() { return this; },
	};
}

/**
 * One execution's evaluation of a folded relation, shared by its reads. Each read starts from the
 * rows already produced and pulls more only as it needs them, so one that stops early (an `exists`,
 * a `limit`) leaves the evaluation paused for the next read instead of making it start again.
 */
export class FoldedEvaluation {
	private readonly rows: Row[] = [];
	private source: AsyncIterator<Row> | undefined;
	private pulling: Promise<void> | undefined;
	private finished = false;

	constructor(
		private readonly evaluate: () => OutputValue,
		private readonly onFinished: (rows: readonly Row[]) => void,
	) {}

	/** An iterator rather than a generator, as in {@link replay}. */
	read(): AsyncIterableIterator<Row> {
		let index = 0;
		return {
			next: async () => {
				// Reads overlap in a self join: one of them pulls, the others wait for its row.
				while (index >= this.rows.length && !this.finished) await (this.pulling ??= this.pull());
				return index < this.rows.length
					? { value: this.rows[index++], done: false }
					: { value: undefined, done: true };
			},
			[Symbol.asyncIterator]() { return this; },
		};
	}

	/** Releases what the evaluation holds, a table-valued function's statement for example. */
	async close(): Promise<void> {
		if (this.finished) return;
		// Set first, so that no read pulls again: a closed source reports an end, which would pass
		// for the relation's own and leave later executions with only the rows read so far.
		this.finished = true;
		// A pull its reader abandoned may still be opening the source. An error went to that reader.
		await this.pulling?.catch(() => undefined);
		if (this.source) await closeIterator(this.source, 'folded relation');
	}

	private async pull(): Promise<void> {
		this.source ??= await this.open();
		const next = await this.source.next();
		if (next.done) {
			this.finished = true;
			this.onFinished(this.rows);
		} else {
			this.rows.push(next.value);
		}
		// Not reached after an error, so a later read fails with it too: the source cannot resume.
		this.pulling = undefined;
	}

	private async open(): Promise<AsyncIterator<Row>> {
		const source = await this.evaluate();
		if (!isAsyncIterable<Row>(source)) {
			throw new QuereusError('Relational evaluation did not produce an async iterable');
		}
		return getAsyncIterator(source);
	}
}

/** Closes the evaluations an execution began and did not read to the end. */
export async function closeFoldedEvaluations(rctx: FoldedReader): Promise<void> {
	if (!rctx.foldedEvaluations) return;
	for (const evaluation of rctx.foldedEvaluations.values()) await evaluation.close();
}
