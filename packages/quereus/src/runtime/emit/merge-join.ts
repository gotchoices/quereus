import type { MergeJoinNode } from '../../planner/nodes/merge-join-node.js';
import type { Instruction, RuntimeContext } from '../types.js';
import { asRun } from '../types.js';
import { emitCallFromPlan, emitPlanNode } from '../emitters.js';
import type { Row, SubProgram } from '../../common/types.js';
import type { EmissionContext } from '../emission-context.js';
import { createLogger } from '../../common/logger.js';
import { buildRowDescriptor } from '../../util/row-descriptor.js';
import { createRowSlot } from '../context-helpers.js';
import { compareSqlValuesFast, createTypedComparator, hasSemanticOrdering } from '../../util/comparison.js';
import type { SqlValue } from '../../common/types.js';
import { effectiveCollationOfTypes } from '../../planner/analysis/comparison-collation.js';
import { joinOutputRow } from './join-output.js';
import { closeIterator } from '../async-util.js';
import { spendWork } from '../work-limit.js';

const log = createLogger('runtime:emit:merge-join');

/**
 * Compare two rows on the equi-join key columns.
 * Returns < 0 if left < right, 0 if equal, > 0 if left > right.
 * Returns null if either side has a NULL key (NULLs never match in equi-joins).
 */
function compareKeys(
	leftRow: Row,
	rightRow: Row,
	leftIndices: number[],
	rightIndices: number[],
	comparators: Array<(a: SqlValue, b: SqlValue) => number>
): number | null {
	for (let i = 0; i < leftIndices.length; i++) {
		const lv = leftRow[leftIndices[i]];
		const rv = rightRow[rightIndices[i]];
		if (lv === null || rv === null) return null;
		const cmp = comparators[i](lv, rv);
		if (cmp !== 0) return cmp;
	}
	return 0;
}

/** True when any key column of `row` is NULL — a key that matches nothing in an equi-join. */
function hasNullKey(row: Row, indices: number[]): boolean {
	for (let i = 0; i < indices.length; i++) {
		if (row[indices[i]] === null) return true;
	}
	return false;
}

/** Shared empty result for a left key the right cursor has no rows for. */
const NO_MATCHES: readonly Row[] = [];

/**
 * Reads the right input of a merge join on demand, buffering only the run of
 * rows whose key values are equal, plus one lookahead row.
 *
 * Premise, unchanged from the fully-materialized form this replaces: both inputs
 * arrive sorted ascending under the key comparators, so a key the cursor has
 * passed is never asked for again and the right input is never read ahead of the
 * left key being matched. Nothing is read until the first {@link RightRunCursor.rowsFor}, which
 * is what makes an empty left side cost no right-side rows at all.
 *
 * Memory is bounded by the largest run of equal right-hand keys rather than by
 * the whole right input.
 */
class RightRunCursor {
	/** The right rows whose key equals the key this cursor is parked on. */
	private run: Row[] = [];
	/** One row already read but belonging to a later key; re-examined on the next advance. */
	private pending: Row | null = null;
	/** Set once the right input has reported `done`. */
	private drained = false;

	constructor(
		private readonly iter: AsyncIterator<Row>,
		private readonly leftIndices: number[],
		private readonly rightIndices: number[],
		private readonly comparators: Array<(a: SqlValue, b: SqlValue) => number>,
	) {}

	/**
	 * No run buffered and no right row left to read, so no later left key can ever
	 * match. INNER and SEMI use this to stop pulling the left input.
	 */
	get atEnd(): boolean {
		return this.drained && this.pending === null && this.run.length === 0;
	}

	/**
	 * Park on `leftRow`'s key and return the right rows that match it, empty when
	 * none do. `leftRow` must have no NULL key column: a NULL key matches nothing
	 * and must not move the cursor off a run a later left row still needs.
	 */
	async rowsFor(leftRow: Row): Promise<readonly Row[]> {
		if (this.run.length > 0) {
			// The run never holds a NULL-key row (the pull loop below skips them) and the
			// caller screens NULL left keys, so the comparison is total here; `null` is
			// handled as "not equal" only to keep the branch exhaustive.
			const cmp = compareKeys(leftRow, this.run[0], this.leftIndices, this.rightIndices, this.comparators);
			// A duplicate left key reuses the run as it stands — that is what reproduces
			// the cross-product the materialized form produced.
			if (cmp === 0) return this.run;
			// Below the run: no match, but keep the run buffered in case a left input
			// that is not in fact ascending comes back to it.
			if (cmp !== null && cmp < 0) return NO_MATCHES;
			this.run = [];
		}

		while (true) {
			const row = await this.nextRight();
			if (row === null) break;
			const cmp = compareKeys(leftRow, row, this.leftIndices, this.rightIndices, this.comparators);
			// A NULL right key never matches, and — since ASC sorts NULLs to one end —
			// cannot end a run either: skip it and keep collecting.
			if (cmp === null) continue;
			// Right key below the left key: it cannot match a later, greater left key either.
			if (cmp > 0) continue;
			if (cmp < 0) {
				// Above the left key, so the run ends here. Hold the row for the next advance.
				this.pending = row;
				break;
			}
			this.run.push(row);
		}
		return this.run;
	}

	/** Release the right input. See {@link closeIterator}. */
	async close(): Promise<void> {
		await closeIterator(this.iter, 'merge join right input');
	}

	/** The next right row, from the lookahead slot if one is held, else from the input. */
	private async nextRight(): Promise<Row | null> {
		if (this.pending !== null) {
			const row = this.pending;
			this.pending = null;
			return row;
		}
		if (this.drained) return null;
		const next = await this.iter.next();
		if (next.done) {
			this.drained = true;
			return null;
		}
		return next.value;
	}
}

/**
 * Emits a merge join instruction.
 *
 * Classic merge-join algorithm, streaming both inputs:
 * 1. Pull the left input one row at a time
 * 2. For each left key, advance the right input just far enough to collect the
 *    "run" of right rows with an equal key, plus the one lookahead row that ends it
 * 3. Produce cross-product of matching left rows × right run
 * 4. LEFT JOIN: emit null-padded rows for left rows with no match
 * 5. INNER / SEMI: stop pulling the left input once the right input is exhausted
 *    and no run is buffered — nothing later can match, and neither type emits an
 *    unmatched left row
 */
export function emitMergeJoin(plan: MergeJoinNode, ctx: EmissionContext): Instruction {
	const leftAttributes = plan.left.getAttributes();
	const rightAttributes = plan.right.getAttributes();

	const leftRowDescriptor = buildRowDescriptor(leftAttributes);
	const rightRowDescriptor = buildRowDescriptor(rightAttributes);

	// Pre-resolve equi-pair column indices and key comparators
	const leftIndices: number[] = [];
	const rightIndices: number[] = [];
	const keyComparators: Array<(a: SqlValue, b: SqlValue) => number> = [];
	const leftIndex = plan.left.getAttributeIndex();
	const rightIndex = plan.right.getAttributeIndex();
	for (const pair of plan.equiPairs) {
		const li = leftIndex.get(pair.leftAttrId) ?? -1;
		const ri = rightIndex.get(pair.rightAttrId) ?? -1;
		if (li === -1 || ri === -1) {
			throw new Error(`MergeJoin: could not resolve equi-pair attr IDs ${pair.leftAttrId}=${pair.rightAttrId}`);
		}
		leftIndices.push(li);
		rightIndices.push(ri);
		// Resolve the pair's comparison collation through the shared provenance
		// lattice (explicit > declared > default > BINARY) so a merge key compares
		// identically to the same `l.k = r.k` under any other join algorithm and the
		// nested-loop fallback. Throws on an explicit/declared conflict — a loud
		// backstop: the extractor declines conflicting pairs outright. LOCKSTEP:
		// merge additionally needs both inputs sorted under THIS collation, and the
		// physical ordering property is collation-blind — so the selection rules
		// (`rule-join-physical-selection`, `rule-monotonic-merge-join`) admit merge
		// only for pairs tagged `collationsMatch` (both sides declare the same
		// collation, making the resolved key collation equal each input's declared
		// sort collation; see EquiJoinPair.collationsMatch in join-utils.ts).
		// Mismatched pairs go to hash join, whose emitter has no ordering premise.
		const collationName = effectiveCollationOfTypes(leftAttributes[li].type, rightAttributes[ri].type);
		const collationFunc = ctx.resolveCollation(collationName);
		// When both sides declare the SAME semantic-ordering logical type (TIMESPAN,
		// JSON), advance/match under the type's compare — the inputs are sorted by it
		// (Sort and index order are typed since the semantic-ordering change), so a
		// collation/text compare here would advance the wrong side and drop matches.
		// Plain pairs (neither side semantic-ordering) keep the storage-class +
		// collation compare. LOCKSTEP: a MIXED pair never arrives —
		// `equi-pair-extractor`'s semantic-ordering gate declines it, because merge
		// needs both inputs sorted in THIS comparator's order and a `timespan` side is
		// sorted by elapsed time while a `text` side is sorted by text, so no single
		// comparator merges them. That is why the gate declines rather than
		// canonicalizing; see its docstring.
		const leftLogical = leftAttributes[li].type.logicalType;
		const rightLogical = rightAttributes[ri].type.logicalType;
		keyComparators.push(leftLogical === rightLogical && hasSemanticOrdering(leftLogical)
			? createTypedComparator(leftLogical, collationFunc)
			: (a, b) => compareSqlValuesFast(a, b, collationFunc));
	}

	const rightColCount = rightAttributes.length;

	// The residual sub-program is a param only when `plan.residualCondition` is set,
	// so `run` is called with two or three args. Declared as a trailing rest tuple
	// rather than an optional param: `residual?: SubProgram` would type as
	// `SubProgram | undefined`, and `undefined` is not a `RuntimeValue`, so the
	// signature would not conform to `InstructionRun` (see `asRun`).
	async function* run(
		rctx: RuntimeContext,
		leftSource: AsyncIterable<Row>,
		rightSource: AsyncIterable<Row>,
		...residual: SubProgram[]
	): AsyncIterable<Row> {
		const residualCallback: SubProgram | undefined = residual[0];
		const { workBudget } = rctx;

		log('Starting %s merge join: %d equi-pairs', plan.joinType.toUpperCase(), plan.equiPairs.length);

		const isSemiOrAnti = plan.joinType === 'semi' || plan.joinType === 'anti';
		// INNER and SEMI emit nothing for an unmatched left row, so once the right
		// cursor can no longer match anything the rest of the left input is dead
		// weight. LEFT and ANTI must keep draining it — their unmatched rows are output.
		const stopsWhenRightEnds = plan.joinType === 'inner' || plan.joinType === 'semi';
		const leftSlot = createRowSlot(rctx, leftRowDescriptor);
		const rightSlot = createRowSlot(rctx, rightRowDescriptor);

		// Explicit iterators rather than `for await`: the right side is advanced from
		// inside the left loop, so the generator must close both itself (see the
		// `finally`). Acquired inside the `try` so a throw from one still closes the other.
		let leftIter: AsyncIterator<Row> | undefined;
		let rightCursor: RightRunCursor | undefined;
		try {
			leftIter = leftSource[Symbol.asyncIterator]();
			rightCursor = new RightRunCursor(
				rightSource[Symbol.asyncIterator](),
				leftIndices,
				rightIndices,
				keyComparators,
			);

			while (true) {
				const next = await leftIter.next();
				if (next.done) break;
				const leftRow = next.value;
				// No `reactivate()` needed on this side, unlike the right: the left input
				// is never read ahead, so while this row is being emitted the left scan's
				// own context — which wins the shared attribute IDs — is parked on this
				// very row. Only the right cursor's lookahead creates a disagreement.
				// No `release()` either, for the same reason in reverse: this slot never
				// re-claims the index, so it never shadows a reader in the left subtree.
				// The right slot cannot shadow one either — the two sides carry disjoint
				// attribute IDs and nothing in the left subtree names a right column.
				leftSlot.set(leftRow);
				let matched = false;

				// A NULL in any key column matches nothing and must leave the right
				// cursor where it is, so the next non-NULL left key still finds its run.
				if (!hasNullKey(leftRow, leftIndices)) {
					// Tear-down-before-pull, the other half of the invariant: every
					// right-input pull of this advance happens inside `rowsFor`, and a
					// `Filter` in that input reading one of these attribute IDs per row
					// must win them while it does. Without this the filter resolves
					// against the previous matched right row — the shape the previous
					// `reactivate()` left behind when the residual rejected it, so no
					// consumer context cycle cleared the claim.
					// NOTE: at most one context-map `delete` per left row — skipped for a
					// NULL key, and a no-op when nothing re-claimed the slot since. Unlike
					// the `reactivate()` below (a plain `set`), `delete` also rebuilds the
					// index entries for the released attribute IDs by walking the remaining
					// live contexts, so it is the dearer of the two; it also runs on the
					// advances `rowsFor` answers from its buffered run without pulling. Not
					// profiled — `bench:gate` moves no counter, and its counters are rows
					// and instruction executions, not time. If merge join ever shows up in
					// a profile, the remedy is the one the `reactivate()` NOTE names:
					// collapse both to once per advance.
					rightSlot.release();
					for (const rightRow of await rightCursor.rowsFor(leftRow)) {
						rightSlot.set(rightRow);
						// The right input's scan is still open and its row context — parked
						// on the lookahead row that ended this run — wins the attribute IDs
						// it shares with this slot, so re-claim them before the residual and
						// the yield read them. Per emitted row, not once per run: see
						// docs/runtime.md § "Invariant: source-attr contexts and child pulls"
						// for why a consumer's own per-row context cycle undoes a run-level
						// re-claim.
						// NOTE: one index re-claim per emitted row. If merge join shows up in
						// a profile, re-inserting the descriptor once per advance (delete +
						// set, as `promote()` does in emit/window.ts) covers a whole run. It
						// must be delete + set — a bare `set` does not move this descriptor
						// behind the scan's in the map's order, and fails
						// `07.5-window.sqllogic:1959`.
						rightSlot.reactivate();

						// Evaluate residual condition if present. Resolve without a
						// per-row microtask hop: `await` only when the sub-program is
						// genuinely a promise. See resolveMaybe in runtime/async-util.ts.
						if (residualCallback) {
							// A rejected pair is never output, so nothing else counts it.
							if (workBudget) spendWork(workBudget, 1);
							const raw = residualCallback(rctx);
							const result = raw instanceof Promise ? await raw : raw;
							if (!result) continue;
						}

						matched = true;
						if (isSemiOrAnti) {
							break;
						}
						yield [...leftRow, ...rightRow] as Row;
					}
				}

				const postRow = joinOutputRow(plan.joinType, matched, isSemiOrAnti, leftRow, rightColCount, rightSlot);
				if (postRow) {
					// Same re-claim, for the NULL padding `joinOutputRow` just set. LEFT's
					// padding is the only case that sets the slot: semi/anti emit the left
					// row alone, and the join exposes no right-side attribute to read.
					if (!isSemiOrAnti) rightSlot.reactivate();
					yield postRow;
				}

				if (stopsWhenRightEnds && rightCursor.atEnd) break;
			}
		} finally {
			leftSlot.close();
			rightSlot.close();
			if (leftIter) await closeIterator(leftIter, 'merge join left input');
			if (rightCursor) await rightCursor.close();
		}
	}

	const leftInstruction = emitPlanNode(plan.left, ctx);
	const rightInstruction = emitPlanNode(plan.right, ctx);

	const params = [leftInstruction, rightInstruction];
	if (plan.residualCondition) {
		const residualInstruction = emitCallFromPlan(plan.residualCondition, ctx);
		params.push(residualInstruction);
	}

	return {
		params,
		run: asRun(run),
		note: `${plan.joinType} join (merge)`
	};
}
