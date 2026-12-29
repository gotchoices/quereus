import type { Row, RuntimeValue } from '../../common/types.js';
import { isRelationalNode, type PlanNode } from '../../planner/nodes/plan-node.js';
import { TableReferenceNode } from '../../planner/nodes/reference.js';
import type { RuntimeContext } from '../types.js';

type RowRun<TArgs extends RuntimeValue[]> = (ctx: RuntimeContext, ...args: TArgs) => AsyncIterable<Row>;

/**
 * Read `rows` to the end before yielding the first one, so the consumer writes nothing
 * while a scan under `rows` is open or still to be opened.
 *
 * With `holdBackFailure`, an error at row N is thrown only after the rows before it were
 * yielded, so it takes effect at its own row's position as it does when streaming. A
 * conflict action that keeps earlier rows (FAIL) needs those rows written by then.
 */
export async function* drainBeforeWriting<T>(rows: AsyncIterable<T>, holdBackFailure: boolean): AsyncGenerator<T> {
	const buffered: T[] = [];
	let failure: { error: unknown } | undefined;
	try {
		for await (const row of rows) {
			buffered.push(row);
		}
	} catch (error) {
		if (!holdBackFailure) throw error;
		failure = { error };
	}
	yield* buffered;
	if (failure) throw failure.error;
}

/**
 * Whether the plan below an UPDATE or DELETE can open a scan after the statement's first
 * write. Such a scan sees that write even on a module with `scanSnapshotIsolation`, which
 * covers only scans already open.
 *
 * - A second table reference may be opened once per row. Any table counts, not only the
 *   target: the statement also writes materialized views over the target and, through
 *   foreign keys, child tables, and a subquery on the target may be answered from such a view.
 * - A relational node with several inputs may reopen one of them per row of another, and
 *   the target may be the reopened one.
 *
 * `plan` itself is not inspected: its relations include the target it writes.
 */
function canScanAfterFirstWrite(plan: PlanNode): boolean {
	// References to one common table expression share a subtree, which counts once.
	const visited = new Set<PlanNode>();
	const pending: PlanNode[] = [...plan.getChildren()];
	let tableReferences = 0;
	while (pending.length > 0) {
		const node = pending.pop()!;
		if (visited.has(node)) continue;
		visited.add(node);
		if (node instanceof TableReferenceNode && ++tableReferences > 1) return true;
		if (isRelationalNode(node) && node.getRelations().length > 1) return true;
		pending.push(...node.getChildren());
	}
	return false;
}

/**
 * Wrap the `run` of the UPDATE or DELETE emitter so that every row, new values included, is
 * computed before the first is passed on, when {@link canScanAfterFirstWrite} says streaming
 * could read the statement's own writes. Otherwise `run` is returned as is and streams.
 *
 * This sits below the constraint checks on purpose. They run one row at a time between the
 * writes, and a self-referencing `on delete restrict` has to see that the statement already
 * deleted a row's children.
 */
export function separateReadPhase<TArgs extends RuntimeValue[]>(plan: PlanNode, run: RowRun<TArgs>): RowRun<TArgs> {
	if (!canScanAfterFirstWrite(plan)) return run;
	return (ctx, ...args) => drainBeforeWriting(run(ctx, ...args), true);
}
