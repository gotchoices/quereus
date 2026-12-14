import { seekRestoresTargetOrder, type KeySetCostLine, type KeySetSemiJoinNode, type KeySetPushdown } from '../../planner/nodes/key-set-semi-join-node.js';
import type { Instruction, RuntimeContext } from '../types.js';
import { asRun } from '../types.js';
import { emitCallFromPlan, emitPlanNode } from '../emitters.js';
import { emitSeqScan } from './scan.js';
import { resolveWindow } from './limit-offset.js';
import type { EmissionContext } from '../emission-context.js';
import type { MaybePromise, Row, SqlValue } from '../../common/types.js';
import { StatusCode } from '../../common/types.js';
import { QuereusError, throwIfAborted } from '../../common/errors.js';
import { IndexConstraintOp } from '../../common/constants.js';
import { encodeIdxStr, makeIdxStrSpec, withWalkDirection } from '../../vtab/idx-str.js';
import type { FilterInfo } from '../../vtab/filter-info.js';
import { buildJoinKeyExtractor } from './join-key-extractor.js';
import { compareSqlValuesFast, createTypedOrderByComparator, getStorageClass, normalizeCollationName } from '../../util/comparison.js';
import { createLogger } from '../../common/logger.js';

const log = createLogger('runtime:emit:key-set-semi-join');

interface KeySetState {
	/** Serialized+normalized keys, for the probe. */
	readonly probe: ReadonlySet<string>;
	/** Raw seek values in index order, or null when the runtime chose to scan. */
	readonly seekKeys: readonly SqlValue[] | null;
}

/**
 * Rewrite a full-scan FilterInfo into the single-column `plan=5` multi-seek the
 * literal-IN arm of `rule-select-access-path` produces for `where col in (…)` —
 * one EQ constraint per key, `argvIndex` 1…K, `inCount=<K>` in the idxStr
 * (`seekWidth` omitted ⇒ 1). Every downstream consumer
 * (`StoreTable.scanMultiSeek`, the memory vtab's scan-plan builder,
 * `IsolatedTable.buildConstraintMatcher`) consumes it unchanged because it
 * cannot be told apart from a literal list.
 *
 * Exported for the plan-time/runtime shape-equivalence unit test.
 */
export function stampMultiSeek(
	base: FilterInfo,
	pushdown: KeySetPushdown,
	keys: readonly SqlValue[],
): FilterInfo {
	const constraints = keys.map((_v, i) => ({
		constraint: { iColumn: pushdown.seekColumnIndex, op: IndexConstraintOp.EQ, usable: true },
		argvIndex: i + 1,
	}));
	const idxStr = encodeIdxStr(makeIdxStrSpec(pushdown.indexName, 'multiSeek',
		withWalkDirection(new Map([['inCount', String(keys.length)]]), pushdown.accessPath.index)));
	return {
		...base,
		idxStr,
		constraints,
		args: keys,
		accessPath: pushdown.accessPath,
		indexInfoOutput: {
			...base.indexInfoOutput,
			idxStr,
			nConstraint: constraints.length,
			aConstraint: constraints.map(c => c.constraint),
			aConstraintUsage: constraints.map(c => ({ argvIndex: c.argvIndex, omit: true })),
			estimatedRows: BigInt(keys.length),
			// The multi-seek is not an ordering plan, so report false — matching the
			// literal-IN arm's shape. This is a plan-shape field no module runtime
			// reads (direction rides `idxStr` / `accessPath`), so clearing it does
			// not disturb the walk order the node may be claiming above: the seek
			// emits in the scanned structure's key order either way.
			orderByConsumed: false,
		},
	};
}

/**
 * Row comparator for the order the seek branch must restore, or null when it need
 * not sort. Built the way `emitSort` builds its own. Sort absorption refused explicit
 * NULLS clauses and non-column sort keys, and the module vouched for the ordered
 * columns' collation, so this agrees with the walk it stands in for.
 */
function buildOrderRestoringComparator(
	plan: KeySetSemiJoinNode,
	ctx: EmissionContext,
): ((a: Row, b: Row) => number) | null {
	if (!seekRestoresTargetOrder(plan.target, plan.pushdown)) return null;
	const attributes = plan.target.getAttributes();
	const keys = (plan.target.physical.ordering ?? []).map(({ column, desc }) => {
		const type = attributes[column].type;
		const collation = ctx.resolveCollation(type.collationName || 'BINARY');
		return {
			column,
			compare: createTypedOrderByComparator(type.logicalType, desc ? 'desc' : 'asc', undefined, collation),
		};
	});
	return (a, b) => {
		for (const { column, compare } of keys) {
			const comparison = compare(a[column], b[column]);
			if (comparison !== 0) return comparison;
		}
		return 0;
	};
}

type ScalarCallback = (ctx: RuntimeContext) => MaybePromise<SqlValue>;

/**
 * Rows a walk delivers before the limit above it stops it, or undefined when it does
 * not stop: a limit of zero or less opens this node only while a writing source is
 * being drained.
 */
async function rowsBeforeWalkStops(
	rctx: RuntimeContext,
	limitFn: ScalarCallback,
	offsetFn: ScalarCallback | undefined,
): Promise<number | undefined> {
	const { limit, offset } = await resolveWindow(rctx, limitFn, offsetFn);
	return limit > 0 ? limit + offset : undefined;
}

/**
 * With `rows` rows wanted and `keys` keys spread evenly, a walk stops after `rows / keys`
 * of its whole cost, so a seek is worth it while
 * `seekCost(keys) <= baselineCost * rows / keys`. Multiplied through by `keys` here.
 *
 * NOTE: on quereus-store a walk reads a whole row-resolution batch (`ROW_RESOLUTION_BATCH`,
 * 256 rows) however small the limit, which this line does not model. Measured over 2000
 * rows with 40 keys and limit 1: the walk read 256 index entries and 256 rows where the
 * seek reads 40 of each. It costs reads, never a row, and the batch size bounds it. If it
 * shows up slow, have the module quote its smallest walk read in `KeySetCostLine`.
 */
function seekBeatsStoppingWalk({ seekAt2, slope, baselineCost }: KeySetCostLine, keys: number, rows: number): boolean {
	return (seekAt2 + slope * (keys - 2)) * keys <= baselineCost * rows;
}

/**
 * Emit a KeySetSemiJoin: drain the key source once into a set, decide
 * seek-vs-scan, then stream the target probing every row against the set. When a
 * seek would lose an order the plan relies on, its rows are buffered and sorted
 * first; the scan branch always streams, so a limit above it can stop it early, which
 * the decision weighs when the node carries a row bound.
 *
 * The probe is unconditional — the pushdown only changes how many rows the
 * target emits. The target leaf is emitted through `emitSeqScan`'s
 * `FilterInfoOverride` hook (the OrdinalSlice pattern): the override reads the
 * per-execution state this run() stamped and either leaves the full-scan
 * FilterInfo untouched or replaces it with the multi-seek.
 */
export function emitKeySetSemiJoin(plan: KeySetSemiJoinNode, ctx: EmissionContext): Instruction {
	const targetAttributes = plan.target.getAttributes();
	const keyAttributes = plan.keySource.getAttributes();

	const targetColIdx = plan.target.getAttributeIndex().get(plan.targetAttrId) ?? -1;
	const keyColIdx = plan.keySource.getAttributeIndex().get(plan.keyAttrId) ?? -1;
	if (targetColIdx === -1 || keyColIdx === -1) {
		throw new QuereusError(
			`KeySetSemiJoin: could not resolve join attr IDs ${plan.targetAttrId}=${plan.keyAttrId}`,
			StatusCode.INTERNAL);
	}

	// Same serialized-key pipeline as the bloom join it replaces — both sides
	// MUST agree bit-for-bit (see join-key-extractor.ts).
	const extractKey = buildJoinKeyExtractor(
		[[targetAttributes[targetColIdx].type, keyAttributes[keyColIdx].type]],
		ctx,
	);
	const targetIndices = [targetColIdx];
	const keyIndices = [keyColIdx];

	// Seek keys are sorted under the INDEX's leading-key-column collation so the
	// stamped multi-seek arrives in index-key order — required by the isolation
	// overlay's ascending-merge assumption and what makes emission deterministic.
	// NOTE: both memory-table branches (scan-layer.ts) and the persistent store
	// (store-table-scan.ts) now also sort a multiSeek's keys into index order
	// themselves (fix/bug-isolation-multiseek-merge-order), so this sort is
	// redundant against those backends today. It is NOT dead: it is the only sort
	// for a backend that does not, and dropping it would silently reintroduce an
	// ordering dependency on backend internals. Keep it.
	const seekCollation = ctx.resolveCollation(
		normalizeCollationName(plan.pushdown.accessPath.index.keyColumns[0].collation ?? 'BINARY'));
	const seekSign = plan.pushdown.seekDescending ? -1 : 1;

	const compareRestoredOrder = buildOrderRestoringComparator(plan, ctx);

	const stateByCtx = new WeakMap<RuntimeContext, KeySetState>();

	const targetInstruction = emitSeqScan(plan.target, ctx, (base, rctx) => {
		const state = stateByCtx.get(rctx);
		if (!state) {
			// The scheduler always runs the target as a child of this node's
			// run(), so a missing state entry is a scheduling bug. A silent
			// full-scan fallback here would be correct but would hide that bug
			// indefinitely — mirrors OrdinalSlice's guard.
			throw new QuereusError(
				'KeySetSemiJoin target executed without key-set initialization',
				StatusCode.INTERNAL);
		}
		if (!state.seekKeys) return base; // scan fallback — unchanged FilterInfo
		return stampMultiSeek(base, plan.pushdown, state.seekKeys);
	});
	const keySourceInstruction = emitPlanNode(plan.keySource, ctx);

	async function* run(
		rctx: RuntimeContext,
		targetRows: AsyncIterable<Row>,
		keyRows: AsyncIterable<Row>,
		...boundFns: ScalarCallback[]
	): AsyncIterable<Row> {
		// === Drain the key source completely into the probe set. Per distinct
		// probe string, keep the FIRST raw value seen as the seek value.
		// NOTE: under a nested-loop rescan this re-drains the key source each
		// pass. Correct but wasteful; the right side is uncorrelated by rule
		// construction, so caching it is a pure optimization that only matters
		// if this shape ever shows up under an NLJ inner.
		const probe = new Set<string>();
		const seekByProbe = new Map<string, SqlValue>();
		for await (const keyRow of keyRows) {
			throwIfAborted(rctx.signal);
			const key = extractKey(keyRow, keyIndices);
			if (key === null) continue; // NULL keys can't match
			if (!probe.has(key)) {
				probe.add(key);
				seekByProbe.set(key, keyRow[keyColIdx]);
			}
		}

		// An empty build side means the semi join emits nothing — the target
		// must not be opened at all.
		if (probe.size === 0) {
			log('Key set empty — target not opened');
			return;
		}

		// === Keys the seek may actually issue. A key outside the target column's own
		// value class (`declaredValueClass`) can equal nothing the column holds, because
		// every pair this node's rule admits is one `=` compares RAW, by storage class.
		// Such a key would only buy a provably empty seek window, so it is dropped here
		// and the counts below are taken from what is left. The probe set is deliberately
		// NOT filtered — it keeps every drained key and still decides membership for
		// every target row, so no answer depends on this.
		const { seekKeyClass } = plan.pushdown;
		const seekable: SqlValue[] = [];
		for (const value of seekByProbe.values()) {
			if (seekKeyClass === undefined || getStorageClass(value) === seekKeyClass) seekable.push(value);
		}

		// No key can equal any value this column holds, so no target row can match — the
		// same disposition as an empty key set, reached for the same reason. This is the
		// mistake case (`where id in (select value from json_each('["150"]'))` against an
		// INTEGER id): it now reads nothing instead of reading the table to return nothing.
		if (seekable.length === 0) {
			log('Key set holds %d keys, none in the target value class — target not opened', probe.size);
			return;
		}

		// The seek issues `seekable.length` keys, so that is the count the module's cost
		// line was asked about. `probe.size` still governs nothing but the probe itself.
		const withinBreakEven = seekable.length <= Math.min(plan.pushdown.maxKeys, plan.pushdown.breakEvenKeys);
		const [limitFn, offsetFn] = boundFns;
		const walkStopsAfter = withinBreakEven && limitFn
			? await rowsBeforeWalkStops(rctx, limitFn, offsetFn)
			: undefined;
		const push = withinBreakEven
			&& (walkStopsAfter === undefined || seekBeatsStoppingWalk(plan.pushdown.costLine, seekable.length, walkStopsAfter));
		let seekKeys: SqlValue[] | null = null;
		if (push) {
			seekKeys = seekable.sort((a, b) => seekSign * compareSqlValuesFast(a, b, seekCollation));
		}
		log('Key set drained: %d distinct keys (%d seekable), %s (breakEven=%d, max=%d, walkStopsAfter=%s)',
			probe.size, seekable.length, push ? 'seeking' : 'scanning',
			plan.pushdown.breakEvenKeys, plan.pushdown.maxKeys, walkStopsAfter ?? 'none');

		stateByCtx.set(rctx, { probe, seekKeys });
		try {
			const restoreOrder = seekKeys ? compareRestoredOrder : null;
			const buffered: Row[] = [];
			for await (const targetRow of targetRows) {
				const key = extractKey(targetRow, targetIndices);
				if (key === null || !probe.has(key)) continue;
				if (restoreOrder) buffered.push(targetRow);
				else yield targetRow;
			}
			if (restoreOrder) yield* buffered.sort(restoreOrder);
		} finally {
			stateByCtx.delete(rctx);
		}
	}

	const params: Instruction[] = [targetInstruction, keySourceInstruction];
	if (plan.rowBound) params.push(emitCallFromPlan(plan.rowBound.limit, ctx));
	if (plan.rowBound?.offset) params.push(emitCallFromPlan(plan.rowBound.offset, ctx));

	return {
		params,
		run: asRun(run),
		note: `key-set semi join (${plan.pushdown.indexName})`,
	};
}
