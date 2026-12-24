import { PlanNodeType } from './plan-node-type.js';
import { PlanNode, type RelationalPlanNode, type BinaryRelationalNode, type PhysicalProperties, type Attribute, type ScalarPlanNode, isRelationalNode } from './plan-node.js';
import type { RelationType } from '../../common/datatype.js';
import type { Scope } from '../scopes/scope.js';
import { StatusCode } from '../../common/types.js';
import { quereusError } from '../../common/errors.js';
import { hashJoinCost } from '../cost/index.js';
import { joinPhysicalRows } from './join-utils.js';
import { analyzeJoinKeyCoverage } from '../util/key-utils.js';
import { isValueDiscriminatingEqualityOfTypes } from '../analysis/comparison-collation.js';
import { physicalSourceRows } from '../util/row-estimates.js';
import { formatExpression } from '../../util/plan-formatter.js';
import { SeqScanNode, IndexScanNode, IndexSeekNode } from './table-access-nodes.js';
import { imposesSameOrder, type AccessPath } from '../../vtab/index-descriptor.js';
import type { StorageClass } from '../../util/comparison.js';

/**
 * Admissible target leaves: a plain sequential scan, an ordering-only index
 * walk (`plan=0`, no constraints) — which reads every row exactly like a full
 * scan and differs only in emission order — or a constrained `IndexSeekNode`.
 * A seek target's `FilterInfo` is the sole enforcer of the predicates recorded
 * in its `pushedConstraints`; `rule-key-set-seek` admits one only after
 * re-applying that predicate as a `Filter` directly above this node, so the
 * seek branch (which replaces the leaf's `FilterInfo` wholesale) cannot lose
 * it, while the scan branch runs the pushed seek untouched. What the node does
 * about the leaf's emission order is settled by {@link seekPreservesTargetOrder}
 * and {@link seekRestoresTargetOrder}, not by the leaf shape. Memory-vtab tables
 * always advertise a primary-key ordering, so their bare scans are ordering-only IndexScans —
 * admitting only SeqScan would make this node unreachable there.
 */
export type KeySetTargetNode = SeqScanNode | IndexScanNode | IndexSeekNode;

/**
 * Engine ceiling on the number of seek keys a runtime-materialized key set may
 * deliver to a module as a multi-seek. Matches the store module's own
 * `MAX_MULTI_SEEK_KEYS`; above this the runtime always falls back to scanning
 * the target, which the module was promised (`RuntimeSetSpec.maxCount`).
 */
export const RUNTIME_SET_MAX_KEYS = 1000;

/**
 * True when the multi-seek this pushdown describes emits in exactly the target
 * leaf's own walk order, so the node may claim the leaf's `ordering` /
 * `monotonicOn` regardless of which branch the runtime picks.
 *
 * The equivalence: the scan branch leaves the leaf's `FilterInfo` untouched, so
 * rows arrive in the walk index's key order; the seek branch replaces it with a
 * `plan=5` multi-seek whose engine-wide contract is that rows come back in the
 * *scanned structure's own key order*, never seek-argument order (pinned by
 * `test/vtab/multiseek-key-order.spec.ts`, honoured by both backends). When the
 * seek index IMPOSES THE WALK INDEX'S ORDER, the seek branch therefore emits a
 * stream order-equivalent to a subsequence of the scan branch's — and a
 * subsequence of an ordered stream is still ordered (a subsequence of a monotonic
 * stream is still monotonic, strictness included: dropping rows cannot create a
 * tie). So under that condition both branches satisfy the leaf's advertised order
 * and the node may claim it.
 *
 * Same order, not the same index: the argument needs only that the two walks agree
 * on emission order, which {@link imposesSameOrder} decides. The index NAME cannot
 * be that test — a module may name each access plan uniquely so that two plans over
 * one index in one statement do not collide in its plan registry, and the same index
 * then arrives as `_primary_` on the walk and `_primary_4` on the seek. A name
 * comparison declines every seek such a module offers, abandoning the whole rewrite
 * (`rule-key-set-seek` logs `decline: merge join propagates the probe order and the
 * seek cannot reproduce it`) and walking the target end to end.
 *
 * Restricted to a single-column index: for a composite index the seek is a
 * leading-column *prefix* multi-seek, one window per key.
 * NOTE: the memory module now claims that shape and emits it in structure order
 * (prefix groups sorted, each walked in index order; pinned by
 * `test/vtab/scan-layer-descending.spec.ts`), so on it this clause can make the
 * seek branch sort a stream that is already ordered. The store's prefix-window
 * order is not pinned by any test, and this predicate is module-agnostic; pin
 * that first if a sort above a composite-index key-set seek ever matters.
 */
export function seekPreservesTargetOrder(
	target: KeySetTargetNode,
	pushdown: KeySetPushdown,
): boolean {
	// A SeqScan advertises no ordering at all — nothing to preserve, nothing to
	// prove. An IndexSeekNode is also always false: the predicate requires an
	// ordering-only index WALK whose index is the seek index, and a constrained
	// seek is neither — its window is predicate-shaped, so a multi-seek over a
	// (generally different) index cannot be argued to be a subsequence of it.
	if (!(target instanceof IndexScanNode)) return false;
	const walk = target.filterInfo.accessPath;
	if (walk?.kind !== 'index' || walk.plan !== 'scan') return false;
	// The load-bearing clause: the seek index imposes the walk index's order.
	if (!imposesSameOrder(walk.index, pushdown.accessPath.index)) return false;
	// Single-column only (see the composite note above). This also keeps
	// `imposesSameOrder`'s role-based arm honest: two descriptors both claiming
	// `role: 'primary'` agree on the order of a COMPOSITE key too, and a composite
	// walk advertises a multi-entry `providesOrdering` that fails the length check
	// below — so a module that misdescribes one cannot reach the subsequence claim.
	const keyColumns = pushdown.accessPath.index.keyColumns;
	if (keyColumns.length !== 1) return false;
	// The advertised order must actually describe the index's key order — this
	// rejects a leaf whose `providesOrdering` says something else (including a
	// reverse walk, whose advertised direction flips against the key column's).
	const ordering = target.providesOrdering;
	if (!ordering || ordering.length !== 1) return false;
	return ordering[0].column === keyColumns[0].columnIndex
		&& ordering[0].desc === (keyColumns[0].desc === true);
}

/**
 * True when the leaf's order is required (a Sort was dropped in its favour, see
 * `orderingLoadBearing`) and a multi-seek would not produce it, so the seek branch
 * must buffer and sort. The scan branch still streams in walk order, so a LIMIT
 * above it stops early. Both branches deliver the order, so the node claims it.
 */
export function seekRestoresTargetOrder(
	target: KeySetTargetNode,
	pushdown: KeySetPushdown,
): boolean {
	if (target instanceof SeqScanNode) return false;
	if (!target.orderingLoadBearing || !target.providesOrdering?.length) return false;
	return !seekPreservesTargetOrder(target, pushdown);
}

/**
 * The module's costs behind a pushdown's break-even, as a straight line over the
 * seek's key count, so the runtime can weigh a seek against a walk that a
 * {@link KeySetRowBound} stops early without asking the module again.
 */
export interface KeySetCostLine {
	/** Module's cost for a two-key runtime-set seek. */
	readonly seekAt2: number;
	/** Added seek cost per key. Zero or negative when more keys cost no more. */
	readonly slope: number;
	/** Module's cost for the plan the seek branch displaces. */
	readonly baselineCost: number;
}

/** How the target's access path is rewritten when the runtime decides to seek. */
export interface KeySetPushdown {
	/** Index name as it must appear in idxStr (the module's own spelling). */
	readonly indexName: string;
	/** Structured identity of that index — always `{ kind: 'index', plan: 'multiSeek' }`. */
	readonly accessPath: Extract<AccessPath, { kind: 'index' }>;
	/** Table column index the seek is on (the index's leading key column). */
	readonly seekColumnIndex: number;
	/** true ⇒ the index's leading key column is DESC, so keys sort descending. */
	readonly seekDescending: boolean;
	/** Engine ceiling the module accepted. Above this the runtime scans instead. */
	readonly maxKeys: number;
	/**
	 * Seek only if the materialized distinct key count is ≤ this (module-cost
	 * break-even). It compares both branches run to completion; a
	 * {@link KeySetRowBound} can still turn a seek into a walk at runtime.
	 */
	readonly breakEvenKeys: number;
	/** The costs `breakEvenKeys` was solved from. */
	readonly costLine: KeySetCostLine;
	/**
	 * Storage class every seek key must belong to, from `declaredValueClass` on the
	 * target column's declared type. `undefined` means "filter nothing" — either the
	 * column is ANY (any class may be stored) or the engine does not vouch for the type.
	 *
	 * The runtime drops every drained key outside this class before issuing the
	 * multi-seek, because such a key matches nothing the column holds. For a well-typed
	 * pair that is a no-op by construction (the key source's own declared type confines
	 * its values to the same class); it does real work only for the untyped arm of
	 * `resolveSeekColumns`'s key-space gate, and even there it changes no answer — only
	 * how many keys the seek issues, and whether the target is opened at all. The probe
	 * set is NOT filtered: it keeps every drained key and still decides membership for
	 * every target row.
	 */
	readonly seekKeyClass: StorageClass | undefined;
}

/**
 * The LIMIT and OFFSET of the `LimitOffset` above a node whose seek must sort. A walk
 * stops once they are met and a sorting seek cannot, so the runtime weighs them against
 * the key count it drained. The instances are shared with that `LimitOffset` and
 * evaluated once by each, so `rule-key-set-seek-row-bound` admits only expressions that
 * give the same value twice without re-reading a table.
 */
export interface KeySetRowBound {
	readonly limit: ScalarPlanNode;
	readonly offset?: ScalarPlanNode;
}

/**
 * Physical semi join that materializes the key-source side into a set once, then
 * streams the target and probes each row against the set — exactly what the hash
 * semi join arm it replaces does — and additionally, when the materialized distinct
 * key count is small enough (≤ min(maxKeys, breakEvenKeys), and worth it against any
 * `rowBound`), rewrites the target leaf's `FilterInfo` at runtime into an ordinary
 * single-column `plan=5` multi-seek so the storage backend reads only the matching rows.
 *
 * The probe never goes away: pushdown only changes how many rows the target
 * emits. An over-fetching seek is trimmed by the probe; a skipped pushdown
 * degrades to that unconditional probe over the untouched walk. The plan-time
 * gates in `rule-key-set-seek` exist to make an under-fetch (rows the seek fails
 * to return, which the probe cannot resurrect) impossible.
 */
export class KeySetSemiJoinNode extends PlanNode implements BinaryRelationalNode {
	override readonly nodeType = PlanNodeType.KeySetSemiJoin;

	constructor(
		scope: Scope,
		/** The access leaf whose FilterInfo gets rewritten at runtime, verbatim. */
		public readonly target: KeySetTargetNode,
		/** Drained once into the key set. Uncorrelated + deterministic by rule gate. */
		public readonly keySource: RelationalPlanNode,
		/** Join key attribute on the target side. */
		public readonly targetAttrId: number,
		/** Join key attribute on the keySource side. */
		public readonly keyAttrId: number,
		public readonly pushdown: KeySetPushdown,
		public readonly rowBound?: KeySetRowBound,
	) {
		// SeqScanNode only declares `estimatedRows` through RelationalPlanNode.
		const targetRows = (target as RelationalPlanNode).estimatedRows ?? 100;
		const keyRows = keySource.estimatedRows ?? 100;
		// Same self-cost the BloomJoinNode this replaces charged (build the key
		// set, probe every target row). The saving is in the *target's* row
		// count, which is not modelled at plan time — the seek-vs-scan decision
		// is deferred to runtime by design; do not invent a discount here.
		// NOTE: on the MERGE arm this also charges more than the MergeJoinNode it
		// replaces (0.8·keys + 0.4·target vs 0.3·(target+keys) — bounded at ~1.33×
		// for a large target), because the runtime work really is build-then-probe,
		// not a co-walk. Nothing behind PostOptimization's `impl` phase makes a
		// keep-or-drop decision on this number today; if a cost reader back there
		// (cache injection, the materialization advisory) ever starts flipping on
		// the delta, model the two arms separately rather than shading this one.
		super(scope, hashJoinCost(keyRows, targetRows));
	}

	// BinaryRelationalNode: probe side / build side, mirroring BloomJoinNode.
	get left(): RelationalPlanNode { return this.target; }
	get right(): RelationalPlanNode { return this.keySource; }

	getAttributes(): readonly Attribute[] {
		// Semi-join semantics: expose only the target side with unchanged ids
		// (mirrors buildJoinAttributes for 'semi').
		return this.target.getAttributes();
	}

	getType(): RelationType {
		// A row-subset of the target: columns and keys survive verbatim.
		return this.target.getType();
	}

	getChildren(): readonly PlanNode[] {
		const children: PlanNode[] = [this.target, this.keySource];
		if (this.rowBound) children.push(this.rowBound.limit);
		if (this.rowBound?.offset) children.push(this.rowBound.offset);
		return children;
	}

	getRelations(): readonly [RelationalPlanNode, RelationalPlanNode] {
		return [this.target, this.keySource];
	}

	get estimatedRows(): number | undefined {
		return this.semiRows(undefined, undefined, this.left.estimatedRows, this.keySource.estimatedRows);
	}

	/**
	 * The row count for a semi join of `target` against `keySource`, derived the same
	 * way the hash/merge semi joins this node replaces derive theirs: a proven cap from
	 * `analyzeJoinKeyCoverage` when the target's join column is unique and the comparison
	 * is value-discriminating ({@link coveragePairs}) — then the output cannot exceed the
	 * key side — else the shared heuristic. Both the logical getter and the
	 * `computePhysical` stamp route through here so the two readings cannot drift — a node estimated at half the target while the joins above it were
	 * planned from a 3-row key list is exactly the disagreement this prevents.
	 */
	private semiRows(
		targetPhysical: PhysicalProperties | undefined,
		keyPhysical: PhysicalProperties | undefined,
		targetRows: number | undefined,
		keyRows: number | undefined,
	): number | undefined {
		const coverage = analyzeJoinKeyCoverage(
			'semi', targetPhysical, keyPhysical,
			this.target.getType(), this.keySource.getType(),
			this.coveragePairs(), targetRows, keyRows,
			this.target.getAttributes().length,
			// A semi join reports no right-side key for this to qualify.
			false,
		);
		return joinPhysicalRows('semi', coverage.estimatedRows, targetRows, keyRows);
	}

	/**
	 * The equi-pair `analyzeJoinKeyCoverage` may mint key coverage from: this node's
	 * single join pair when its comparison is value-discriminating, else none.
	 *
	 * This is `valueFactPairs`' gate — which every other caller of that analysis applies
	 * to its `EquiJoinPair`s — restated for a node that stores join keys as attribute ids
	 * and so has no pair object carrying the flag. It is load-bearing, not defensive: a
	 * NOCASE comparison matches value-DIFFERENT target rows, so a target column unique
	 * under a FINER collation stops bounding the output at the key count ('a' and 'A' are
	 * two distinct primary-key rows and both survive against a single key 'A'), and the
	 * cap would claim an upper bound the node demonstrably exceeds.
	 *
	 * Returning no pair does not lose the ≤1-row case: `isUnique([], rel)` IS the
	 * at-most-one-row predicate, so a provably single-row target still caps — correctly,
	 * since its output is one row whatever the comparison collation is.
	 */
	private coveragePairs(): ReadonlyArray<{ left: number; right: number }> {
		const left = this.target.getAttributeIndex().get(this.targetAttrId) ?? -1;
		const right = this.keySource.getAttributeIndex().get(this.keyAttrId) ?? -1;
		if (left < 0 || right < 0) return [];
		const valueEqual = isValueDiscriminatingEqualityOfTypes(
			this.target.getAttributes()[left].type,
			this.keySource.getAttributes()[right].type,
		);
		return valueEqual ? [{ left, right }] : [];
	}

	computePhysical(childrenPhysical: PhysicalProperties[]): Partial<PhysicalProperties> {
		const targetPhysical = childrenPhysical[0];
		// The output is a row-subset of the target with identical attributes, so
		// the target's row-level facts survive: FDs, equivalence classes,
		// constant bindings, domain constraints, and INDs (all per-row claims
		// that hold on any subset).
		//
		// `ordering` and `monotonicOn` are claimed when `seekPreservesTargetOrder`
		// holds — then both runtime branches (the untouched walk and the multi-seek
		// over the same index) emit in the leaf's own key order, so the claim is
		// independent of the seek-vs-scan decision; see that predicate's doc for the
		// subsequence argument. `ordering` alone is claimed when
		// `seekRestoresTargetOrder` holds, because the seek branch sorts into it. Both
		// predicates are DERIVED here rather than carried as constructor flags:
		// later PostOptimization rules may rebuild the leaf through
		// `withChildren`, and a stale flag would be a wrong-order plan, while a
		// re-derivation against the current target cannot go stale. When neither
		// holds, emission order depends on the runtime decision and claiming
		// either property would let a Sort be elided that the plan needs —
		// matching BloomJoinNode, which propagates neither.
		//
		// `accessCapabilities` stays dropped either way: those advertise a
		// leaf's ability to serve a later pushdown, and this node is not a leaf.
		// Dropping capabilities loses optimizations, never correctness.
		return {
			...this.claimedOrder(targetPhysical),
			// Same derivation as the logical getter, over the PHYSICAL child counts —
			// the logical getters read `undefined` through the physical access node
			// this semi-join targets.
			estimatedRows: this.semiRows(
				targetPhysical,
				childrenPhysical[1],
				physicalSourceRows(targetPhysical, this.left),
				physicalSourceRows(childrenPhysical[1], this.keySource),
			),
			fds: targetPhysical?.fds,
			equivClasses: targetPhysical?.equivClasses,
			constantBindings: targetPhysical?.constantBindings,
			domainConstraints: targetPhysical?.domainConstraints,
			inds: targetPhysical?.inds,
		};
	}

	private claimedOrder(targetPhysical: PhysicalProperties | undefined): Partial<PhysicalProperties> {
		if (seekPreservesTargetOrder(this.target, this.pushdown)) {
			return { ordering: targetPhysical?.ordering, monotonicOn: targetPhysical?.monotonicOn };
		}
		return seekRestoresTargetOrder(this.target, this.pushdown) ? { ordering: targetPhysical?.ordering } : {};
	}

	withChildren(newChildren: readonly PlanNode[]): PlanNode {
		const expectedLength = this.getChildren().length;
		if (newChildren.length !== expectedLength) {
			quereusError(`KeySetSemiJoinNode expects ${expectedLength} children, got ${newChildren.length}`, StatusCode.INTERNAL);
		}
		const [newTarget, newKeySource, newLimit, newOffset] = newChildren;
		if (!(newTarget instanceof SeqScanNode) && !(newTarget instanceof IndexScanNode) && !(newTarget instanceof IndexSeekNode)) {
			quereusError('KeySetSemiJoinNode: first child must be a SeqScanNode, IndexScanNode, or IndexSeekNode', StatusCode.INTERNAL);
		}
		if (!isRelationalNode(newKeySource)) {
			quereusError('KeySetSemiJoinNode: second child must be a RelationalPlanNode', StatusCode.INTERNAL);
		}
		if (newTarget === this.target && newKeySource === this.keySource
			&& newLimit === this.rowBound?.limit && newOffset === this.rowBound?.offset) {
			return this;
		}
		return new KeySetSemiJoinNode(
			this.scope,
			newTarget,
			newKeySource as RelationalPlanNode,
			this.targetAttrId,
			this.keyAttrId,
			this.pushdown,
			this.rowBound && { limit: newLimit as ScalarPlanNode, offset: newOffset as ScalarPlanNode | undefined },
		);
	}

	override toString(): string {
		return `KEY SET SEMI JOIN on [${this.targetAttrId}=${this.keyAttrId}] via ${this.pushdown.indexName}`;
	}

	override getLogicalAttributes(): Record<string, unknown> {
		return {
			joinType: 'semi',
			algorithm: 'key-set',
			indexName: this.pushdown.indexName,
			seekColumnIndex: this.pushdown.seekColumnIndex,
			maxKeys: this.pushdown.maxKeys,
			breakEvenKeys: this.pushdown.breakEvenKeys,
			preservesTargetOrder: seekPreservesTargetOrder(this.target, this.pushdown),
			restoresTargetOrder: seekRestoresTargetOrder(this.target, this.pushdown),
			rowBoundLimit: this.rowBound && formatExpression(this.rowBound.limit),
			rowBoundOffset: this.rowBound?.offset && formatExpression(this.rowBound.offset),
			targetRows: this.left.estimatedRows,
			keySourceRows: this.keySource.estimatedRows,
		};
	}
}
