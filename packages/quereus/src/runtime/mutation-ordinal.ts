import type { Row } from '../common/types.js';
import type { RuntimeContext } from './types.js';

/**
 * Wrap an INSERT source so `rctx.mutationOrdinal` holds the 1-based ordinal of the
 * row about to be produced. The column-default projection runs upstream when each
 * row is *pulled*, so the ordinal is set immediately before `it.next()` — that pull
 * drives the default evaluation for exactly that row, and `mutation_ordinal()` reads
 * the just-set value. Saved/restored so a nested mutation (an FK cascade, a
 * row-time backing write) does not see a stale ordinal, and cleared in `finally` so
 * it never leaks past the statement.
 *
 * The source closes before the ordinal is restored: it may be wrapped too (a held row,
 * emit/constraint-check.ts), and its own restore must not be the last.
 */
export async function* stampMutationOrdinal(rctx: RuntimeContext, rows: AsyncIterable<Row>): AsyncIterable<Row> {
	const saved = rctx.mutationOrdinal;
	const it = rows[Symbol.asyncIterator]();
	let ordinal = 0;
	try {
		while (true) {
			rctx.mutationOrdinal = ordinal + 1;
			const next = await it.next();
			if (next.done) break;
			ordinal += 1;
			yield next.value;
		}
	} finally {
		try {
			if (it.return) await it.return();
		} finally {
			rctx.mutationOrdinal = saved;
		}
	}
}
