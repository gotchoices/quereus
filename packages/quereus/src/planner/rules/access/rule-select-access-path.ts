/**
 * Rule: Select Access Path
 *
 * Required Characteristics:
 * - Node must be a RetrieveNode representing a virtual table access boundary
 * - Module must support either supports() (query-based) or getBestAccessPlan() (index-based)
 *
 * Applied When:
 * - RetrieveNode needs to be converted to appropriate physical access method
 *
 * Benefits: Enables cost-based access path selection and module-specific execution
 */

import { createLogger } from '../../../common/logger.js';
import type { PlanNode, ScalarPlanNode } from '../../nodes/plan-node.js';
import { isRelationalNode, type RelationalPlanNode } from '../../nodes/plan-node.js';
import type { OptContext } from '../../framework/context.js';
import { RetrieveNode } from '../../nodes/retrieve-node.js';
import { RemoteQueryNode } from '../../nodes/remote-query-node.js';
import { SeqScanNode, IndexScanNode, IndexSeekNode, EmptyResultNode, type AccessPathAdvertisement } from '../../nodes/table-access-nodes.js';
import { seqScanCost } from '../../cost/index.js';
import {
	constrainedColumns,
	filterCollationOn,
	fillsEqualityRoleOn,
	moduleSeekFiltersProblem,
	provesEmpty,
	type ColumnMeta,
	type ConstraintOp,
	type BestAccessPlanRequest,
	type BestAccessPlanResult,
} from '../../../vtab/best-access-plan.js';
import { makeEmptyFilterInfo, makeFullScanFilterInfo, type FilterInfo } from '../../../vtab/filter-info.js';
import { PRIMARY_INDEX_NAME, PRIMARY_PHYSICAL_INDEX_NAME, resolveIndexDescriptor, type AccessPath, type IndexDescriptor, type IndexPlanKind } from '../../../vtab/index-descriptor.js';
import { encodeIdxStr, makeIdxStrSpec, withWalkDirection } from '../../../vtab/idx-str.js';
import { quereusError } from '../../../common/errors.js';
import { StatusCode } from '../../../common/types.js';
import type { IndexConstraint } from '../../../vtab/index-info.js';
import type { SqlValue } from '../../../common/types.js';
import type { ScalarType } from '../../../common/datatype.js';
import { compareSqlValues, normalizeCollationName } from '../../../util/comparison.js';
import type { Scope } from '../../scopes/scope.js';
import { TableReferenceNode } from '../../nodes/reference.js';
import { FilterNode } from '../../nodes/filter.js';
import { extractConstraintsForTable, type PredicateConstraint as PlannerPredicateConstraint, type RangeSpec, createTableInfoFromNode } from '../../analysis/constraint-extractor.js';
import { LiteralNode, BinaryOpNode } from '../../nodes/scalar.js';
import type { TableSchema } from '../../../schema/table.js';
import { columnNeverNullOnRead } from '../../../vtab/capabilities.js';
import type * as AST from '../../../parser/ast.js';
import { IndexConstraintOp } from '../../../common/constants.js';
import { isIndexStyleContext } from '../shared/index-style-context.js';

const log = createLogger('optimizer:rule:select-access-path');
const warnLog = createLogger('optimizer:rule:select-access-path').extend('warn');

/**
 * Resolve the structured {@link AccessPath} for an index arm.
 *
 * `indexName` is the name that lands in `idxStr` — `accessPlan.indexName` for a seek,
 * `accessPlan.orderingIndexName` for an ordering-only walk, `_primary_` for the legacy
 * arms. When the engine cannot resolve it (a per-plan alias the module minted without
 * supplying an `indexDescriptor`) we record `unresolvedIndex` and warn, rather than
 * guessing: an order-sensitive consumer must be able to refuse the plan.
 *
 * The one exception is a `moduleSeek` plan that claims no order: nothing above relies on
 * its emission order, so it is recorded as `unorderedIndex` without a warning. That is the
 * multi-dimensional-index case, whose order no `IndexDescriptor` can state.
 */
function buildIndexAccessPath(
	tableSchema: TableSchema,
	accessPlan: BestAccessPlanResult,
	indexName: string,
	plan: IndexPlanKind,
): AccessPath {
	const index = resolveIndexDescriptor(tableSchema, accessPlan, indexName);
	if (index) return { kind: 'index', index, plan };
	if (plan === 'moduleSeek' && !claimsEmissionOrder(accessPlan)) {
		return { kind: 'unorderedIndex', indexName, plan };
	}
	warnLog(
		'access plan for table %s named index %s which the engine cannot resolve; module should return indexDescriptor',
		tableSchema.name, indexName,
	);
	return { kind: 'unresolvedIndex', indexName, plan };
}

/** Whether the plan says anything about the order it emits rows in. */
function claimsEmissionOrder(accessPlan: BestAccessPlanResult): boolean {
	return (accessPlan.providesOrdering?.length ?? 0) > 0 || accessPlan.monotonicOn !== undefined;
}

/** The descriptor an index `accessPath` walks, whose `reverse` flag the `idxStr` must restate. */
function walkedIndex(accessPath: AccessPath): IndexDescriptor | undefined {
	return accessPath.kind === 'index' ? accessPath.index : undefined;
}

/**
 * Derive a seek/scan FilterInfo from the arm's shared `base`: the encoded `idxStr` and
 * the structured `accessPath` are both projections of the same (indexName, plan, params)
 * triple — direction included, see {@link withWalkDirection} — so they cannot drift.
 */
function makeIndexFilterInfo(
	base: FilterInfo,
	tableSchema: TableSchema,
	accessPlan: BestAccessPlanResult,
	indexName: string,
	plan: IndexPlanKind,
	constraints: ReadonlyArray<{ constraint: IndexConstraint; argvIndex: number }>,
	params?: ReadonlyMap<string, string>,
): FilterInfo {
	const accessPath = buildIndexAccessPath(tableSchema, accessPlan, indexName, plan);
	const idxStr = encodeIdxStr(makeIdxStrSpec(indexName, plan, withWalkDirection(params, walkedIndex(accessPath))));
	return {
		...base,
		constraints,
		idxStr,
		accessPath,
		indexInfoOutput: {
			...base.indexInfoOutput,
			idxStr,
			// Reflect the seek's consumed constraints so EXPLAIN's matchedClauses
			// counts them; `base` is seeded from a full scan and carries none.
			aConstraintUsage: constraints.map(c => ({ argvIndex: c.argvIndex, omit: true })),
		},
	};
}

/**
 * Derive the FilterInfo for an ordering-only index walk (`plan=0`). Unlike a seek this
 * also stamps `indexInfoOutput.idxStr` and `orderByConsumed`, because the runtime reads
 * the consumed-ordering flag off the IndexInfo rather than the FilterInfo.
 */
function makeOrderedScanFilterInfo(
	base: FilterInfo,
	tableSchema: TableSchema,
	accessPlan: BestAccessPlanResult,
	indexName: string,
): FilterInfo {
	const accessPath = buildIndexAccessPath(tableSchema, accessPlan, indexName, 'scan');
	const idxStr = encodeIdxStr(makeIdxStrSpec(indexName, 'scan', withWalkDirection(undefined, walkedIndex(accessPath))));
	return {
		...base,
		idxStr,
		accessPath,
		indexInfoOutput: {
			...base.indexInfoOutput,
			idxStr,
			orderByConsumed: true,
		},
	};
}

/**
 * Extract the monotonic-ordering advertisement from a `BestAccessPlanResult`,
 * or return undefined when nothing is advertised. The result is forwarded to
 * the physical leaf node so it can lift the advertisement onto its
 * `physical.monotonicOn` / `physical.accessCapabilities`.
 */
function extractAdvertisement(plan: BestAccessPlanResult): AccessPathAdvertisement | undefined {
	if (!plan.monotonicOn && !plan.supportsOrdinalSeek && !plan.supportsAsofRight) {
		return undefined;
	}
	const advertisement: AccessPathAdvertisement = {};
	if (plan.monotonicOn) advertisement.monotonicOn = plan.monotonicOn;
	if (plan.supportsOrdinalSeek) advertisement.supportsOrdinalSeek = true;
	if (plan.supportsAsofRight) advertisement.supportsAsofRight = true;
	return advertisement;
}

export function ruleSelectAccessPath(node: PlanNode, context: OptContext): PlanNode | null {
	// Guard: node must be a RetrieveNode
	if (!(node instanceof RetrieveNode)) {
		return null;
	}

	const retrieveNode = node as RetrieveNode;
	const tableSchema = retrieveNode.tableRef.tableSchema;
	const vtabModule = retrieveNode.vtabModule;

	log('Selecting access path for retrieve over table %s', tableSchema.name);

	// Always allow fallback to sequential scan to guarantee physicalization
	// even when no specialized support is available.

	// If grow-retrieve established an index-style context, reuse it directly
	// NOTE: `retrieveNode.source` is intentionally NOT rebuilt on this path. Once an
	// index-style moduleCtx exists it is the sole authority for what the access applies
	// (accessPlan + handledFilters + residualPredicate); nothing this branch emits comes
	// from `source`. A predicate written into `source` after the ctx is set is therefore
	// silently lost — exactly the bug rule-predicate-pushdown's isIndexStyleContext guard
	// prevents. Rebuilding from `source` here is NOT the fix: this branch also legitimately
	// discards a Sort/LimitOffset that sort-absorption already elided, so rebuilding
	// would resurrect them. `source` is still read elsewhere (rule-grow-retrieve's
	// `collectBindingsInPlan` and `trySortAbsorbViaIndexOrdering`'s constraint sweep), so
	// it is dead as an execution channel, not dead weight — do not stop populating it.
	if (isIndexStyleContext(retrieveNode.moduleCtx)) {
		log('Using index-style context provided by grow-retrieve');
		const accessPlan = retrieveNode.moduleCtx.accessPlan;
		const originalConstraints = retrieveNode.moduleCtx.originalConstraints;
		const physicalLeaf: RelationalPlanNode = stampRowBound(
			selectPhysicalNode(
				retrieveNode.tableRef, accessPlan, originalConstraints,
				retrieveNode.moduleCtx.orderingLoadBearing === true),
			retrieveNode.moduleCtx.rowBound);
		if (retrieveNode.moduleCtx.residualPredicate) {
			return new FilterNode(retrieveNode.scope, physicalLeaf, retrieveNode.moduleCtx.residualPredicate);
		}
		return physicalLeaf;
	}

	// Check if module supports query-based execution via supports() method.
	// `supports()` is consulted FIRST because it can collapse multi-operator
	// pipelines (e.g. Aggregate-over-scan) into a single `RemoteQueryNode`.
	// When `supports()` declines, fall through to `getBestAccessPlan()` so a
	// module that exposes BOTH methods (the lamina-quereus adapter) can still
	// have its index-based access plan honoured — without this fall-through
	// the rule would `createSeqScan` immediately and silently drop every
	// WHERE constraint, since `supports()` only handles whole-subtree shapes.
	// See `tickets/complete/quereus-vtab-equality-filter-ignored`.
	if (vtabModule.supports && typeof vtabModule.supports === 'function') {
		log('Module has supports() method - checking support for current pipeline');

		// Check if module supports the current pipeline
		const assessment = vtabModule.supports(retrieveNode.source);

		if (assessment) {
			log('Pipeline supported - creating RemoteQueryNode (cost: %d)', assessment.cost);
			return new RemoteQueryNode(
				retrieveNode.scope,
				retrieveNode.source,
				retrieveNode.tableRef,
				assessment.ctx
			);
		}
		log('Pipeline not supported by module - falling through to index-based access path');
	}

	// Check if module supports index-based execution via getBestAccessPlan() method
	if (vtabModule.getBestAccessPlan && typeof vtabModule.getBestAccessPlan === 'function') {
		log('Module has getBestAccessPlan() method - using index-based execution for %s', tableSchema.name);

		return createIndexBasedAccess(retrieveNode, context);
	}

	// Fall back to sequential scan if module has no access planning support.
	// When the Retrieve's `source` carries additional operators (Filter, Sort,
	// LimitOffset) — typically produced when `rule-grow-retrieve` previously
	// slid them in — we MUST re-apply them above the `SeqScan`. Without this
	// the operators would be silently dropped and downstream callers would
	// see unfiltered rows. See
	// `tickets/complete/quereus-vtab-equality-filter-ignored`.
	log('No access planning support, using sequential scan for %s', tableSchema.name);
	const seqScan = createSeqScan(retrieveNode.tableRef);
	if (retrieveNode.source === retrieveNode.tableRef) {
		return seqScan;
	}
	return rebuildPipelineWithNewLeaf(retrieveNode.source, retrieveNode.tableRef, seqScan as unknown as RelationalPlanNode);
}

/**
 * Hand the module the stop it was granted at plan time (`IndexStyleContext.rowBound`) as
 * `FilterInfo.limit` on the access leaf — the run-time instruction a module truncates to,
 * and one a wrapping module can withhold.
 *
 * Only a bare scan or seek leaf gets it. When physical selection wrapped the leaf in a
 * `Filter` — a collation residual over a coarser index, or a claimed filter it did not
 * consume — that `Filter` can reject rows the module counted toward the bound: the seek
 * over-fetches by design, and under the isolation layer staged rows reach the `Filter`
 * unchecked against a constraint the leaf's `FilterInfo` does not carry. The plan stays
 * as priced; the module just reads until the `LIMIT` above stops pulling.
 */
function stampRowBound(physical: RelationalPlanNode, rowBound: number | undefined): RelationalPlanNode {
	if (rowBound === undefined) return physical;
	if (physical instanceof SeqScanNode || physical instanceof IndexScanNode || physical instanceof IndexSeekNode) {
		return physical.withRowBound(rowBound);
	}
	log('Leaving the granted row bound off: physical selection put %s above the leaf', physical.nodeType);
	return physical;
}

/**
 * Create index-based access for modules that support getBestAccessPlan()
 */
function createIndexBasedAccess(retrieveNode: RetrieveNode, context: OptContext): PlanNode {
	const tableSchema = retrieveNode.tableRef.tableSchema;
	const vtabModule = retrieveNode.vtabModule;

	// Check if we have pre-computed access plan from ruleGrowRetrieve
	let accessPlan: BestAccessPlanResult;
	let constraints: PlannerPredicateConstraint[];
	let residualPredicate: ScalarPlanNode | undefined;
	let orderingLoadBearing = false;

	if (isIndexStyleContext(retrieveNode.moduleCtx)) {
		// Use pre-computed access plan from grow rule
		log('Using pre-computed access plan from grow rule');
		accessPlan = retrieveNode.moduleCtx.accessPlan;
		constraints = retrieveNode.moduleCtx.originalConstraints;
		residualPredicate = retrieveNode.moduleCtx.residualPredicate;
		orderingLoadBearing = retrieveNode.moduleCtx.orderingLoadBearing === true;
	} else {
		// Extract constraints from grown pipeline in source using table instance key
		const tInfo = createTableInfoFromNode(retrieveNode.tableRef, `${tableSchema.schemaName}.${tableSchema.name}`);
		constraints = extractConstraintsForTable(retrieveNode.source, tInfo.relationKey);

		// Build request for getBestAccessPlan
		const request: BestAccessPlanRequest = {
			columns: tableSchema.columns.map((col, index) => ({
				index,
				name: col.name,
				type: col.logicalType,
				isPrimaryKey: col.primaryKey || false,
				isUnique: col.primaryKey || false // For now, assume only PK columns are unique
			} as ColumnMeta)),
			filters: constraints,
			// Relayed as-is: a measured empty table is `0` and must reach the module as
			// `0`, and only `undefined` (never analyzed) means unknown — the module's cue
			// to substitute a size of its own. (Was `|| undefined`, which spelt 0 unknown.)
			estimatedRows: retrieveNode.tableRef.estimatedRows
		};

		// Use the vtab module's getBestAccessPlan method to get an optimized access plan
		accessPlan = vtabModule.getBestAccessPlan!(context.db, tableSchema, request) as BestAccessPlanResult;
	}

	// Choose physical node based on access plan
	const physicalLeaf: RelationalPlanNode = selectPhysicalNode(retrieveNode.tableRef, accessPlan, constraints, orderingLoadBearing);

	// If the Retrieve source contained a pipeline (e.g., Filter/Sort/Project), rebuild it above the physical leaf.
	//
	// NOTE: on this path (no index-style moduleCtx) an absorbed `Filter` in `source` is
	// preserved verbatim, so a constraint the seek below already consumed is applied a
	// second time above it — redundant, not wrong. This is NOT confined to a module
	// exposing both `supports()` and `getBestAccessPlan()`, as this note previously said:
	// `rule-grow-retrieve`'s seek-versus-scan veto leaves any index-style module in exactly
	// this state, `rule-predicate-pushdown` then absorbs the predicate into `source`, and
	// the shipped memory backend reproduces it (`id in (<60 keys>)` over a 10-row ANALYZEd
	// table plans as FILTER over INDEXSEEK). Tracked, together with the veto whose decline
	// is what routes here, as
	// `bug-declined-push-down-is-rebuilt-as-seek-plus-duplicate-filter`; the local half of
	// the fix is to pass the consumed set out and skip rebuilding a `Filter` whose
	// constraints the leaf already claimed.
	let rebuiltPipeline: RelationalPlanNode = physicalLeaf;
	if (retrieveNode.source !== retrieveNode.tableRef) {
		log('Rebuilding Retrieve pipeline above physical access node');
		rebuiltPipeline = rebuildPipelineWithNewLeaf(retrieveNode.source, retrieveNode.tableRef, physicalLeaf);
	}

	// Wrap with residual predicate if present (on top of rebuilt pipeline)
	let finalNode: PlanNode = rebuiltPipeline;
	if (residualPredicate) {
		log('Wrapping rebuilt pipeline with residual filter');
		finalNode = new FilterNode(rebuiltPipeline.scope, rebuiltPipeline, residualPredicate);
	}

	log('Selected access for table %s (cost: %f, rows: %s)', tableSchema.name, accessPlan.cost, accessPlan.rows);
	return finalNode;
}

/**
 * Rebuilds a relational pipeline by replacing the specified leaf with a new leaf.
 * Preserves all operators (e.g., Filter, Sort, Project) above the leaf.
 */
function rebuildPipelineWithNewLeaf(
	pipelineRoot: RelationalPlanNode,
	oldLeaf: RelationalPlanNode,
	newLeaf: RelationalPlanNode
): RelationalPlanNode {
	if (pipelineRoot === oldLeaf) {
		return newLeaf;
	}
	const children = pipelineRoot.getChildren();
	const newChildren: PlanNode[] = children.map(child => {
		if (isRelationalNode(child)) {
			return rebuildPipelineWithNewLeaf(child, oldLeaf, newLeaf);
		}
		return child; // keep scalar children unchanged
	});
	return pipelineRoot.withChildren(newChildren) as RelationalPlanNode;
}

/**
 * The set of constraints a physical-node selection actually turned into a seek key,
 * a `FilterInfo.constraints` entry, or a collation-cover residual. Threaded (mutable)
 * through {@link selectPhysicalNodeFromPlan} / {@link selectPhysicalNodeLegacy} so
 * {@link reattachUnconsumedConstraints} can tell which claimed filters were dropped.
 * Membership is by object identity — constraint objects are unique per predicate.
 */
type ConsumedSet = Set<PlannerPredicateConstraint>;

/**
 * True for a constraint no row can fail, so a `Filter` re-checking it could reject nothing:
 * `is not null` on a column that never reads NULL (declared `not null` and verified —
 * `columnNeverNullOnRead`). Sound under the isolation layer too, since
 * `not null` is enforced when a row is staged, and tombstones (whose non-key columns are
 * null) never reach the emitted stream.
 */
function holdsForEveryRow(tableSchema: TableSchema, constraint: PlannerPredicateConstraint): boolean {
	return constraint.op === 'IS NOT NULL' && columnNeverNullOnRead(tableSchema, constraint.columnIndex);
}

/**
 * Re-check above the scan every filter the module claimed and this rule did not consume.
 *
 * `rule-grow-retrieve` residualizes only *unhandled* constraints, so a claimed filter that
 * never became a seek key or bound would otherwise be enforced only by the module's own
 * scan. That is too little in two ways:
 *  - this rule consumes at most one constraint per column per role (the first `=`/`IN`, the
 *    first lower bound, the first upper bound), so a redundant `v > 10 and v > 30` claimed
 *    whole is seeked nowhere;
 *  - a module honouring its claim only sees its own rows. The isolation layer merges staged
 *    rows into that stream and checks them against `FilterInfo.constraints` alone, so a
 *    staged row failing a claimed `is null` or `like` is emitted unless this `Filter`
 *    removes it.
 *
 * A claim this rule cannot consume therefore never removes a filter. What it still buys is
 * the module's pricing and the licence to truncate (`truncationIsSafe` in
 * `rule-grow-retrieve`), which stays sound with this `Filter` under the LIMIT: a module
 * honouring its claim produces no row the `Filter` rejects, so the rows it counted survive.
 * Skipped for an `EmptyResultNode` leaf, where filtering is dead weight.
 *
 * NOTE: the `Filter` discounts `estimatedRows` again on top of the module's `rows`, which
 * already priced the claim. No in-tree module claims a non-tautological non-seek filter, so
 * only out-of-tree modules see this; if it flips a join strategy for one, stamp this `Filter`
 * with selectivity 1.
 *
 * NOTE: `MATCH` does not parse as an operator today, so it never gets here. If it ever does,
 * a reattached `MATCH` runs the engine's scalar evaluation, which may not know the module's
 * semantics. Decide then whether to exempt it, knowing an exemption brings the staged-row
 * leak back for that operator.
 *
 * NOTE: `FilterNode` announces a column `where c is not null` keeps as NOT NULL, and the
 * statement's result type is read from the optimized plan. That holds only because no seek
 * role consumes a module-claimed `IS NOT NULL`, so this function always puts it back in a
 * `Filter` (or `holdsForEveryRow` already types the column NOT NULL). A change that consumes
 * it as a seek bound (backlog `feat-store-claim-is-not-null-seek-bound`) removes the `Filter`
 * and the narrowed announcement with it, unless the announced-type step of
 * `feat-filter-narrows-on-null-rejecting-comparisons` lands first.
 */
function reattachUnconsumedConstraints(
	tableRef: TableReferenceNode,
	accessPlan: BestAccessPlanResult,
	constraints: PlannerPredicateConstraint[],
	consumed: ConsumedSet,
	leaf: RelationalPlanNode,
): RelationalPlanNode {
	if (leaf instanceof EmptyResultNode) return leaf;

	const lost = constraints.filter((c, i) =>
		accessPlan.handledFilters[i] === true
		&& !consumed.has(c)
		&& !holdsForEveryRow(tableRef.tableSchema, c));
	if (lost.length === 0) return leaf;

	const predicate = combineResidualExpressions(lost.map(c => c.sourceExpression));
	if (!predicate) return leaf;

	log('Reattaching %d handled-but-unconsumed constraint(s) as a residual filter', lost.length);
	return new FilterNode(tableRef.scope, leaf, predicate);
}

/**
 * Select the appropriate physical node based on access plan.
 *
 * `orderingLoadBearing` records that a SortNode was dropped on the strength of
 * this plan's `providesOrdering` (sort absorption) — lifted onto the
 * ordering-only IndexScan leaf so emission-order-changing rewrites decline.
 *
 * Exported for `rules/join/index-nested-loop.ts`, which feeds it synthesized
 * correlated equality constraints so a per-outer-row seek gets the same
 * collation-cover / composite-seek / NULL-handling / reattach treatment as a
 * pushed user predicate. Callers must inspect the result: this function
 * degrades to a SeqScan + residual on a collation decline and to an
 * EmptyResultNode on an impossible predicate.
 */
export function selectPhysicalNode(
	tableRef: TableReferenceNode,
	accessPlan: BestAccessPlanResult,
	constraints: PlannerPredicateConstraint[],
	orderingLoadBearing = false,
): RelationalPlanNode {

	// Empty result optimization (e.g., IS NULL on NOT NULL column).
	//
	// Folding deletes the table read entirely, so the only signal that licenses it is the
	// module's explicit PROOF that nothing can satisfy the filters it claimed
	// (`BestAccessPlanResult.provablyEmpty`). `rows` is deliberately NOT consulted: it is an
	// estimate, and reading `rows === 0` as a proof deleted the read of a module that rounded
	// a very selective estimate down, or that honestly reported a table empty at PLAN time —
	// after which a statement writing rows into that table and reading them back returns
	// nothing.
	//
	// `provesEmpty` is the same well-formedness test `validateAccessPlan` enforces, kept in
	// one place so the fold and the validation cannot drift. It runs here as well as there
	// because not every module validates its own plan (the store module does not), so a
	// half-expressed proof — no filter claimed, or a non-zero `rows` — declines instead of
	// deleting a read.
	if (provesEmpty(accessPlan)) {
		log('Using empty result (impossible predicate detected)');
		return createEmptyResultNode(tableRef);
	}

	// Default FilterInfo for the physical nodes. Each index arm below spreads this and
	// overrides `idxStr` / `accessPath` for the index it chose. `??`: a module's `rows: 0` is
	// its estimate and is relayed as one; 1000 stands in only for a module that gave none.
	const filterInfo: FilterInfo = makeFullScanFilterInfo(accessPlan.cost, accessPlan.rows ?? 1000);

	// Convert OrderingSpec[] to the format expected by physical nodes
	const providesOrdering = accessPlan.providesOrdering?.map(spec => ({
		column: spec.columnIndex,
		desc: spec.desc
	}));

	const consumed: ConsumedSet = new Set();
	const leaf = selectLeaf(tableRef, accessPlan, constraints, filterInfo, providesOrdering, consumed, orderingLoadBearing);

	// Record on a seek leaf what its FilterInfo is now the sole enforcer of. Iterate
	// `constraints` (not the Set) so the recorded order is deterministic and identical
	// across the index-aware and legacy arms.
	const stamped = stampSeekProvenance(leaf, constraints.filter(c => consumed.has(c)), orderingLoadBearing);

	return reattachUnconsumedConstraints(tableRef, accessPlan, constraints, consumed, stamped);
}

/**
 * Record on an IndexSeek leaf which planner-level constraints its `FilterInfo` is
 * enforcing, plus whether its emission order is load-bearing. Descends through the
 * collation-residual `Filter` the seek arms may wrap it in ({@link withCoverResidual}, on a
 * `COARSER_SAFE` cover), rebuilding on the way back out.
 *
 * A non-seek leaf (SeqScan after a collation decline, EmptyResult, IndexScan — which
 * carries `orderingLoadBearing` from its own construction) is returned unchanged.
 *
 * NOTE: `FilterNode` is the only wrapper descended through, matching the one wrapper the
 * seek arms actually produce ({@link withCoverResidual}'s collation residual). If a future arm wraps
 * its seek in anything else, the stamp is skipped silently rather than failing loudly and
 * the seek looks like it enforces nothing — add that node type here when such an arm lands.
 */
function stampSeekProvenance(
	node: RelationalPlanNode,
	pushedConstraints: PlannerPredicateConstraint[],
	orderingLoadBearing: boolean,
): RelationalPlanNode {
	if (node instanceof IndexSeekNode) {
		return node.withProvenance(pushedConstraints, orderingLoadBearing);
	}
	if (node instanceof FilterNode) {
		const inner = stampSeekProvenance(node.source, pushedConstraints, orderingLoadBearing);
		// `withChildren` rather than `new FilterNode(...)`: it short-circuits to `this`
		// when the stamp was a no-op and carries every field the constructor would
		// otherwise have to re-list.
		return node.withChildren([inner, node.predicate]) as RelationalPlanNode;
	}
	return node;
}

/**
 * Pick the physical-selection arm for `accessPlan`:
 *  - module-listed seek arguments (`moduleSeekFilters`) — the module named every filter
 *    it enforces, so the engine picks nothing;
 *  - index-aware — the module named an index and its seek columns;
 *  - legacy — infer the access from the constraints and the primary key.
 */
function selectLeaf(
	tableRef: TableReferenceNode,
	accessPlan: BestAccessPlanResult,
	constraints: PlannerPredicateConstraint[],
	filterInfo: FilterInfo,
	providesOrdering: { column: number; desc: boolean }[] | undefined,
	consumed: ConsumedSet,
	orderingLoadBearing: boolean,
): RelationalPlanNode {
	if (accessPlan.moduleSeekFilters !== undefined) {
		return selectPhysicalNodeFromModuleSeek(tableRef, accessPlan, constraints, filterInfo, providesOrdering, consumed);
	}
	return usesIndexAwarePath(accessPlan)
		? selectPhysicalNodeFromPlan(tableRef, accessPlan, constraints, filterInfo, providesOrdering, consumed, orderingLoadBearing)
		: selectPhysicalNodeLegacy(tableRef, accessPlan, constraints, filterInfo, providesOrdering, consumed, orderingLoadBearing);
}

/**
 * Physical node selection for a plan carrying `moduleSeekFilters`: the module enforces the
 * listed filters inside `indexName` and receives their values, in list order, as
 * `FilterInfo.args`. The engine consumes exactly the listed filters — never a filter the
 * module did not handle — and `reattachUnconsumedConstraints` re-checks every other handled
 * one above the seek.
 *
 * The leaf is always an `IndexSeekNode` (zero seek keys for an empty list), unless a listed
 * filter compares with a literal NULL (no row can match) or the collation cover declines
 * (a scan with the listed filters as residual).
 */
function selectPhysicalNodeFromModuleSeek(
	tableRef: TableReferenceNode,
	accessPlan: BestAccessPlanResult,
	constraints: PlannerPredicateConstraint[],
	filterInfo: FilterInfo,
	providesOrdering: { column: number; desc: boolean }[] | undefined,
	consumed: ConsumedSet,
): RelationalPlanNode {
	const tableSchema = tableRef.tableSchema;
	// Loud, not a silent scan: a malformed list is a module bug, and not every module runs
	// `validateAccessPlan` (the store module does not).
	const problem = moduleSeekFiltersProblem(constraints, accessPlan);
	if (problem !== undefined) {
		quereusError(`Access plan for table '${tableSchema.name}': ${problem}`, StatusCode.INTERNAL);
	}
	const indexName = accessPlan.indexName!;
	const listed = accessPlan.moduleSeekFilters!.map(i => constraints[i]);
	// Every return below consumes the listed filters — as seek keys, as the collation
	// residual, or by folding to an empty result.
	for (const c of listed) consumed.add(c);

	if (listed.some(isLiteralNullComparison)) {
		log('Module seek on %s compares with a literal NULL — using empty result', indexName);
		return createEmptyResultNode(tableRef);
	}

	const cover = moduleSeekCover(tableSchema, accessPlan, listed);
	if (!cover.useIndex) {
		log('Declining module seek on %s (collation mismatch) — sequential scan + residual', indexName);
		const scan = createSeqScan(tableRef);
		return cover.residual ? new FilterNode(tableRef.scope, scan, cover.residual) : scan;
	}

	const seekKeys = listed.map(c => moduleSeekKey(tableRef, c));
	const seekConstraints: { constraint: IndexConstraint; argvIndex: number }[] = listed.map((c, k) => ({
		constraint: { iColumn: c.columnIndex, op: moduleSeekIndexOp(c), usable: true },
		argvIndex: k + 1,
	}));
	const fi = makeIndexFilterInfo(filterInfo, tableSchema, accessPlan, indexName, 'moduleSeek', seekConstraints);
	const physicalIndexName = indexName === PRIMARY_INDEX_NAME ? PRIMARY_PHYSICAL_INDEX_NAME : indexName;

	log('Using module seek on %s (%d listed filter(s))', physicalIndexName, listed.length);
	return makeIndexSeek(
		tableRef,
		fi,
		physicalIndexName,
		seekKeys,
		listed.some(isRangeComparison),
		providesOrdering,
		accessPlan.cost,
		extractAdvertisement(accessPlan),
	);
}

/** True for a listed `<`, `<=`, `>` or `>=`; the other listable ops are equalities. */
function isRangeComparison(c: PlannerPredicateConstraint): c is PlannerPredicateConstraint & { op: RangeOp } {
	return c.op === '>' || c.op === '>=' || c.op === '<' || c.op === '<=';
}

/** The `FilterInfo` operator a listed filter is delivered as: a single-value `IN` is an `=`. */
function moduleSeekIndexOp(c: PlannerPredicateConstraint): IndexConstraintOp {
	return isRangeComparison(c) ? opToIndexOp(c.op) : IndexConstraintOp.EQ;
}

/** The seek key (the run-time value) a listed filter delivers. */
function moduleSeekKey(tableRef: TableReferenceNode, c: PlannerPredicateConstraint): ScalarPlanNode {
	const columnType = columnScalarType(tableRef, c.columnIndex);
	return isRangeComparison(c)
		? rangeSeekKey(tableRef.scope, c, columnType)
		: equalitySeekKey(tableRef.scope, c, columnType);
}

/**
 * The collation cover for a module seek's listed filters. Every listed filter, equalities
 * included, takes the RANGE rule: the module compares each one inside its own index, which
 * may order by that column, so any collation mismatch declines. That is forced per
 * constraint with `rule: 'range'`, since {@link classifyCollationCover} otherwise derives
 * the rule from the operator. The index's key collation is read through
 * {@link resolveIndexKeyCollations}; a column the index does not describe, or an index that
 * does not resolve at all, is taken as BINARY — the module gets no collation with its
 * constraints, so BINARY is what it compares under.
 *
 * Shared with {@link orderingClaimSurvivesCollation} so the arm and the ordering check
 * cannot disagree about whether the seek survives.
 *
 * NOTE: accepted tradeoff — a NOCASE equality on a NOCASE index column needs
 * `honorsCollatedRangeBounds` here (the equality lattice would not), and a non-BINARY
 * predicate on an undescribed index always declines; a module that wants either describes
 * its index or uses `seekColumnIndexes`.
 */
function moduleSeekCover(
	tableSchema: TableSchema,
	accessPlan: BestAccessPlanResult,
	listed: readonly PlannerPredicateConstraint[],
): CollationCoverDecision {
	const collations = resolveIndexKeyCollations(tableSchema, accessPlan, accessPlan.indexName!);
	return classifyCollationCover(
		listed.map(c => ({ colIdx: c.columnIndex, constraint: c, rule: 'range' as const })),
		colIdx => collations?.get(colIdx) ?? 'BINARY',
		accessPlan.honorsCollatedRangeBounds === true,
	);
}

/**
 * Index-aware physical node selection using module-provided indexName and seekColumnIndexes.
 * Works for both primary key and secondary indexes.
 */
function selectPhysicalNodeFromPlan(
	tableRef: TableReferenceNode,
	accessPlan: BestAccessPlanResult,
	constraints: PlannerPredicateConstraint[],
	filterInfo: FilterInfo,
	providesOrdering: { column: number; desc: boolean }[] | undefined,
	consumed: ConsumedSet,
	orderingLoadBearing = false,
): RelationalPlanNode {
	const advertisement = extractAdvertisement(accessPlan);
	// Whether this module's runtime honours the index collation for range bounds —
	// gates the collation-matched non-BINARY range/prefix seek (see classifyConstraintCover).
	const honorsCollatedRangeBounds = accessPlan.honorsCollatedRangeBounds === true;
	const seekCols = accessPlan.seekColumnIndexes!;
	// Map accessPlan.indexName to physical node indexName ('_primary_' → 'primary')
	const physicalIndexName = accessPlan.indexName === PRIMARY_INDEX_NAME ? PRIMARY_PHYSICAL_INDEX_NAME : accessPlan.indexName!;
	// idxStr uses the raw name (scan-plan builder maps '_primary_' → 'primary')
	const idxStrName = accessPlan.indexName!;

	// Build a map of constraints by column index for quick lookup
	const constraintsByCol = new Map<number, PlannerPredicateConstraint[]>();
	for (const c of constraints) {
		if (!constraintsByCol.has(c.columnIndex)) constraintsByCol.set(c.columnIndex, []);
		constraintsByCol.get(c.columnIndex)!.push(c);
	}

	const handledByCol = handledSingleColumns(accessPlan, constraints);

	// Per-column, per-role pickers. Each returns the FIRST constraint in `constraints`
	// order filling that role — the positional contract module authors must claim
	// against (see docs/module-authoring.md). Redundant same-role duplicates are never
	// picked and are recovered by `reattachUnconsumedConstraints`.
	const isHandled = (c: PlannerPredicateConstraint): boolean => handledByCol.has(c.columnIndex);
	const findPrefixEq = (colIdx: number): PlannerPredicateConstraint | undefined =>
		(constraintsByCol.get(colIdx) ?? []).find(c =>
			(c.op === '=' || (c.op === 'IN' && Array.isArray(c.value) && (c.value as unknown[]).length === 1)) && isHandled(c));
	const findLower = (colIdx: number): PlannerPredicateConstraint | undefined =>
		(constraintsByCol.get(colIdx) ?? []).find(c => (c.op === '>' || c.op === '>=') && isHandled(c));
	const findUpper = (colIdx: number): PlannerPredicateConstraint | undefined =>
		(constraintsByCol.get(colIdx) ?? []).find(c => (c.op === '<' || c.op === '<=') && isHandled(c));

	// Check if all seek columns have equality constraints (=, IN, or a TUPLE_IN listing them)
	const eqBySeekCol = new Map<number, PlannerPredicateConstraint>();
	let allEquality = true;
	for (const colIdx of seekCols) {
		const eqConstraint = pickSeekEquality(constraints, accessPlan.handledFilters, handledByCol, colIdx);
		if (eqConstraint) {
			eqBySeekCol.set(colIdx, eqConstraint);
		} else {
			allEquality = false;
			break;
		}
	}

	if (allEquality && eqBySeekCol.size === seekCols.length) {
		const picks = [...new Set(eqBySeekCol.values())];

		// Collation-cover analysis: a seek over an index whose per-column collation
		// differs from the predicate's effective comparison collation is NOT a
		// complete substitute for the predicate. Decline (scan + residual) on an
		// unsafe mismatch; keep the seek and re-apply a residual when the index is a
		// provable superset (BINARY predicate over a coarser index). See
		// `index-collation-mismatch-residual-filter`. A TUPLE_IN is classified per column,
		// under that column's own collation.
		const cover = classifyCollationCover(
			seekCols.map(colIdx => {
				const constraint = eqBySeekCol.get(colIdx)!;
				return { colIdx, constraint, collation: filterCollationOn(constraint, colIdx) };
			}),
			indexColumnCollationLookup(tableRef.tableSchema, accessPlan, idxStrName),
			honorsCollatedRangeBounds,
		);

		// Every arm below returns, and each consumes the per-seek-column equality
		// constraints — as seek keys, or as the residual a collation decline or a coarser
		// index re-applies. The exception is a TUPLE_IN the seek keys on only in part: its
		// projected keys over-fetch, so unless the cover's residual already re-checks it,
		// it stays unconsumed and `reattachUnconsumedConstraints` re-applies it.
		for (const c of picks) {
			if (seeksWholly(c, eqBySeekCol) || cover.residualConstraints.includes(c)) consumed.add(c);
		}

		if (!cover.useIndex) {
			log('Declining index seek on %s (collation mismatch) — sequential scan + residual', physicalIndexName);
			const scan = createSeqScan(tableRef);
			return cover.residual ? new FilterNode(tableRef.scope, scan, cover.residual) : scan;
		}
		const finishSeek = (leaf: IndexSeekNode): RelationalPlanNode =>
			withCoverResidual(tableRef, leaf, cover);

		const hasMultiValueIn = picks.some(c =>
			c.op === 'IN' && Array.isArray(c.value) && (c.value as unknown[]).length > 1
		);

		// Composite multi-seek: the keys come from several columns' value lists, or from a
		// TUPLE_IN's whole keys (on any number of seek columns, one included).
		if (picks.some(c => c.op === 'TUPLE_IN') || (hasMultiValueIn && seekCols.length > 1)) {
			const keys = compositeSeekKeys(tableRef, seekCols, eqBySeekCol);
			if (!keys) {
				// Every key is NULL-bearing ⇒ no row can match.
				log('Composite multi-seek on %s has only NULL-bearing keys — using empty result', physicalIndexName);
				return createEmptyResultNode(tableRef);
			}
			const seekWidth = seekCols.length;
			const seekConstraints: { constraint: IndexConstraint; argvIndex: number }[] = keys.seekKeys.map((_sk, i) => ({
				constraint: { iColumn: seekCols[i % seekWidth], op: IndexConstraintOp.EQ, usable: true },
				argvIndex: i + 1,
			}));
			const params = new Map([['inCount', String(keys.keyCount)]]);
			if (seekWidth > 1) params.set('seekWidth', String(seekWidth));
			const fi = makeIndexFilterInfo(
				filterInfo, tableRef.tableSchema, accessPlan, idxStrName, 'multiSeek', seekConstraints, params,
			);

			log('Using composite index multi-seek on %s (%d seeks, width %d)', physicalIndexName, keys.keyCount, seekWidth);
			return finishSeek(makeIndexSeek(
				tableRef,
				fi,
				physicalIndexName,
				keys.seekKeys,
				false,
				providesOrdering,
				accessPlan.cost,
				advertisement,
			));
		}

		if (hasMultiValueIn) {
			// Multi-seek: IN on single-column index
			const colIdx = seekCols[0];
			const inConstraint = eqBySeekCol.get(colIdx)!;
			const rawValues = inConstraint.value as unknown as SqlValue[];

			let seekKeys: ScalarPlanNode[];
			if (Array.isArray(inConstraint.valueExpr)) {
				// Mixed-binding IN (from OR collapse): some values are dynamic, so the
				// runtime scan-layer dedup/NULL-skip stays authoritative — keep the raw
				// list and let it perform set-membership at execution time.
				seekKeys = inConstraint.valueExpr;
			} else {
				// Pure-literal IN: collapse duplicate literals and drop NULLs so the
				// advertised inCount reflects the effective distinct non-null seek count.
				const effectiveValues = reduceLiteralSeekValues(rawValues);
				if (effectiveValues.length === 0) {
					// Every seek key is NULL ⇒ no row can match. Emit an empty result
					// rather than a zero-key multi-seek (inCount=0 would parse back to no
					// equalityKeys and degrade to an unbounded full-index walk).
					log('IN-list is entirely NULL literals on %s — using empty result', physicalIndexName);
					return createEmptyResultNode(tableRef);
				}
				// NOTE: each literal keeps its OWN value and is merely TYPED from the target
				// column — nothing is converted here. That is sound because a numeric index
				// key's identity is its value, not the JS representation holding it (see
				// `sharesSeekKeySpace`, types/builtin-types.ts): `where i in (1.0, 2.0)` on
				// an INTEGER column seeks the very keys `1` and `2` encode to, and returns
				// both rows. Do NOT "fix" this by coercing through the column's `parse` —
				// `INTEGER_TYPE.parse(1.5)` truncates to 1, and this arm reports the IN
				// fully handled, so no residual survives to reject the `i = 1` row that
				// `where i in (1.5)` must not return.
				const colType = columnScalarType(tableRef, colIdx);
				seekKeys = effectiveValues.map(v => literalFromValue(tableRef.scope, v, colType));
			}

			const inConstraints: { constraint: IndexConstraint; argvIndex: number }[] = seekKeys.map((_sk, i) => ({
				constraint: { iColumn: colIdx, op: IndexConstraintOp.EQ, usable: true },
				argvIndex: i + 1,
			}));
			const fi = makeIndexFilterInfo(
				filterInfo, tableRef.tableSchema, accessPlan, idxStrName, 'multiSeek', inConstraints,
				new Map([['inCount', String(seekKeys.length)]]),
			);

			log('Using index multi-seek on %s (IN with %d values)', physicalIndexName, seekKeys.length);
			return finishSeek(makeIndexSeek(
				tableRef,
				fi,
				physicalIndexName,
				seekKeys,
				false,
				providesOrdering,
				accessPlan.cost,
				advertisement,
			));
		}

		// A literal NULL in any seek column makes the (row-value) equality UNKNOWN ⇒
		// no row can match. Emit an empty result rather than a doomed point-seek so
		// EXPLAIN stays honest (EmptyResult, not a degraded IndexSeek/SeqScan). A
		// dynamic `valueExpr` is left to the scan-layer runtime guard (Part A).
		if ([...eqBySeekCol.values()].some(isLiteralNullComparison)) {
			log('Equality seek on %s has a literal NULL key — using empty result', physicalIndexName);
			return createEmptyResultNode(tableRef);
		}

		// Standard equality seek on all seek columns
		const seekKeys: ScalarPlanNode[] = seekCols.map(colIdx =>
			equalitySeekKey(tableRef.scope, eqBySeekCol.get(colIdx)!, columnScalarType(tableRef, colIdx))
		);

		const eqConstraints: { constraint: IndexConstraint; argvIndex: number }[] = seekCols.map((colIdx, i) => ({
			constraint: { iColumn: colIdx, op: IndexConstraintOp.EQ, usable: true },
			argvIndex: i + 1,
		}));
		const fi = makeIndexFilterInfo(
			filterInfo, tableRef.tableSchema, accessPlan, idxStrName, 'eqSeek', eqConstraints,
		);

		log('Using index seek on %s (equality)', physicalIndexName);
		return finishSeek(makeIndexSeek(
			tableRef,
			fi,
			physicalIndexName,
			seekKeys,
			false,
			providesOrdering,
			accessPlan.cost,
			advertisement,
		));
	}

	// Check for prefix-equality + trailing-range pattern
	if (!allEquality && seekCols.length > 1) {
		const prefixEqCols: number[] = [];
		let trailingRangeCol: number | undefined;
		for (const colIdx of seekCols) {
			if (findPrefixEq(colIdx)) {
				prefixEqCols.push(colIdx);
			} else {
				if (findLower(colIdx) || findUpper(colIdx)) trailingRangeCol = colIdx;
				break;
			}
		}

		if (prefixEqCols.length > 0 && trailingRangeCol !== undefined) {
			const prefixConstraints: ConsumedConstraint[] = prefixEqCols.map(colIdx =>
				({ colIdx, constraint: findPrefixEq(colIdx)! }));
			const lower = findLower(trailingRangeCol);
			const upper = findUpper(trailingRangeCol);

			// Every arm below returns, consuming the prefix equalities plus the first
			// lower/upper trailing bound — as seek keys, as the residual re-applied above
			// the scan on a collation decline, or (for a coarser-safe prefix equality) as
			// the residual re-applied above the seek itself.
			for (const { constraint } of prefixConstraints) consumed.add(constraint);
			if (lower) consumed.add(lower);
			if (upper) consumed.add(upper);

			// A literal NULL in any prefix-equality column makes every row-value
			// comparison UNKNOWN ⇒ no match. Emit an empty result rather than relying
			// on the runtime prefix walk breaking on the first row. Part A does not
			// cover this path (it walks via `equalityPrefix`, not `equalityKey`), so
			// the plan-time check is the robustness guarantee here.
			if (prefixConstraints.some(({ constraint }) => isLiteralNullComparison(constraint))) {
				log('Prefix-range seek on %s has a literal NULL prefix key — using empty result', physicalIndexName);
				return createEmptyResultNode(tableRef);
			}

			// Collation-cover: each constraint is judged by its own operator's rule. A
			// prefix equality pins its column to ONE group of the index — contiguous, and
			// ordered inside by the trailing bound's column — so it takes the equality
			// rule, and a BINARY one over a coarser key column keeps the seek with the
			// equality re-applied above it (the group is a superset). The trailing bound
			// takes the range rule: a bound compared under a collation other than the key
			// column's selects rows that are not a contiguous slice of the group, so it
			// declines to a scan + residual.
			const coverConstraints: ConsumedConstraint[] = [...prefixConstraints];
			if (lower) coverConstraints.push({ colIdx: trailingRangeCol, constraint: lower });
			if (upper) coverConstraints.push({ colIdx: trailingRangeCol, constraint: upper });
			const cover = classifyCollationCover(coverConstraints, indexColumnCollationLookup(tableRef.tableSchema, accessPlan, idxStrName), honorsCollatedRangeBounds);
			if (!cover.useIndex) {
				log('Declining prefix-range seek on %s (collation mismatch) — sequential scan + residual', physicalIndexName);
				const scan = createSeqScan(tableRef);
				return cover.residual ? new FilterNode(tableRef.scope, scan, cover.residual) : scan;
			}

			const seekKeys: ScalarPlanNode[] = [];
			const allConstraints: { constraint: IndexConstraint; argvIndex: number }[] = [];
			let argv = 1;

			// Add prefix equality values
			for (const { colIdx, constraint } of prefixConstraints) {
				seekKeys.push(equalitySeekKey(tableRef.scope, constraint, columnScalarType(tableRef, colIdx)));
				allConstraints.push({ constraint: { iColumn: colIdx, op: IndexConstraintOp.EQ, usable: true }, argvIndex: argv });
				argv++;
			}

			// Add trailing range values
			const trailingRangeType = columnScalarType(tableRef, trailingRangeCol);
			if (lower) {
				allConstraints.push({ constraint: { iColumn: trailingRangeCol, op: opToIndexOp(lower.op as RangeOp), usable: true }, argvIndex: argv });
				seekKeys.push(rangeSeekKey(tableRef.scope, lower, trailingRangeType));
				argv++;
			}
			if (upper) {
				allConstraints.push({ constraint: { iColumn: trailingRangeCol, op: opToIndexOp(upper.op as RangeOp), usable: true }, argvIndex: argv });
				seekKeys.push(rangeSeekKey(tableRef.scope, upper, trailingRangeType));
				argv++;
			}

			const fi = makeIndexFilterInfo(
				filterInfo, tableRef.tableSchema, accessPlan, idxStrName, 'prefixRangeSeek', allConstraints,
				new Map([['prefixLen', String(prefixEqCols.length)]]),
			);

			log('Using index prefix-range seek on %s (prefix=%d cols)', physicalIndexName, prefixEqCols.length);
			const prefixRangeSeek = makeIndexSeek(
				tableRef,
				fi,
				physicalIndexName,
				seekKeys,
				true,
				providesOrdering,
				accessPlan.cost,
				advertisement,
			);
			return withCoverResidual(tableRef, prefixRangeSeek, cover);
		}
	}

	// Check for range constraints on the LEADING seek column only. A standalone range
	// seek emits its bounds positionally into `seekKeys` and the runtime applies them to
	// the index's leading column, so a range on a *later* seek column is usable only via
	// the prefix-range path above — which requires every preceding seek column to be
	// pinned by a single-valued equality. Picking a later column here would bound the
	// leading column with the wrong value and silently drop rows (`a in (1,2) and b > 15`
	// over an index on `(a, b)`: the multi-value IN is not a prefix key, so `b`'s bound
	// would be seeked against `a`). When the leading column carries no bound we decline;
	// `reattachUnconsumedConstraints` re-applies the claimed range as a residual.
	const leadingSeekCol = seekCols[0];
	const rangeCol = (leadingSeekCol !== undefined && (findLower(leadingSeekCol) || findUpper(leadingSeekCol)))
		? leadingSeekCol
		: undefined;

	if (rangeCol !== undefined) {
		const lower = findLower(rangeCol);
		const upper = findUpper(rangeCol);

		// Both arms below return, consuming the first lower/upper bound — as seek
		// bounds, or (on a collation decline) as the residual above the scan.
		if (lower) consumed.add(lower);
		if (upper) consumed.add(upper);

		// Collation-cover: a range seek under a collation that differs from the
		// predicate's reorders the index window, so it is never a superset — decline
		// to a scan + residual on any mismatch.
		{
			const coverConstraints: ConsumedConstraint[] = [];
			if (lower) coverConstraints.push({ colIdx: rangeCol, constraint: lower });
			if (upper) coverConstraints.push({ colIdx: rangeCol, constraint: upper });
			const cover = classifyCollationCover(coverConstraints, indexColumnCollationLookup(tableRef.tableSchema, accessPlan, idxStrName), honorsCollatedRangeBounds);
			if (!cover.useIndex) {
				log('Declining range seek on %s (collation mismatch) — sequential scan + residual', physicalIndexName);
				const scan = createSeqScan(tableRef);
				return cover.residual ? new FilterNode(tableRef.scope, scan, cover.residual) : scan;
			}
		}

		const seekKeys: ScalarPlanNode[] = [];
		const rangeConstraints: { constraint: IndexConstraint; argvIndex: number }[] = [];

		let argv = 1;
		const rangeColType = columnScalarType(tableRef, rangeCol);
		if (lower) {
			rangeConstraints.push({ constraint: { iColumn: rangeCol, op: opToIndexOp(lower.op as RangeOp), usable: true }, argvIndex: argv });
			seekKeys.push(rangeSeekKey(tableRef.scope, lower, rangeColType));
			argv++;
		}
		if (upper) {
			rangeConstraints.push({ constraint: { iColumn: rangeCol, op: opToIndexOp(upper.op as RangeOp), usable: true }, argvIndex: argv });
			seekKeys.push(rangeSeekKey(tableRef.scope, upper, rangeColType));
			argv++;
		}

		const fi = makeIndexFilterInfo(
			filterInfo, tableRef.tableSchema, accessPlan, idxStrName, 'rangeSeek', rangeConstraints,
		);

		log('Using index seek (range) on %s', physicalIndexName);
		return makeIndexSeek(
			tableRef,
			fi,
			physicalIndexName,
			seekKeys,
			true,
			providesOrdering,
			accessPlan.cost,
			advertisement,
		);
	}

	// Check for OR_RANGE constraint on a seek column
	const orRangeConstraint = constraints.find(c =>
		c.op === 'OR_RANGE' && c.ranges && c.ranges.length > 0 &&
		seekCols.includes(c.columnIndex) && handledByCol.has(c.columnIndex)
	);

	if (orRangeConstraint && orRangeConstraint.ranges) {
		const ranges = orRangeConstraint.ranges as RangeSpec[];

		// Both arms below return, consuming this OR_RANGE — as the multi-range seek's
		// bounds, or (on a collation decline) as the residual above the scan.
		consumed.add(orRangeConstraint);

		// Collation-cover: an OR_RANGE seek walks multiple index windows whose order
		// follows the index collation; any mismatch makes them non-supersets, so
		// decline to a scan + residual.
		{
			const cover = classifyCollationCover(
				[{ colIdx: orRangeConstraint.columnIndex, constraint: orRangeConstraint }],
				indexColumnCollationLookup(tableRef.tableSchema, accessPlan, idxStrName),
				honorsCollatedRangeBounds,
			);
			if (!cover.useIndex) {
				log('Declining OR_RANGE seek on %s (collation mismatch) — sequential scan + residual', physicalIndexName);
				const scan = createSeqScan(tableRef);
				return cover.residual ? new FilterNode(tableRef.scope, scan, cover.residual) : scan;
			}
		}

		// Build seekKeys: for each range, emit lower value then upper value
		// Encode which ops each range has in rangeOps string
		const seekKeys: ScalarPlanNode[] = [];
		const rangeOps: string[] = [];

		const orRangeColType = columnScalarType(tableRef, orRangeConstraint.columnIndex);
		for (const range of ranges) {
			const parts: string[] = [];
			if (range.lower) {
				const opStr = range.lower.op === '>=' ? 'ge' : 'gt';
				parts.push(opStr);
				seekKeys.push(range.lower.valueExpr
					?? literalFromValue(tableRef.scope, range.lower.value, orRangeColType));
			}
			if (range.upper) {
				const opStr = range.upper.op === '<=' ? 'le' : 'lt';
				parts.push(opStr);
				seekKeys.push(range.upper.valueExpr
					?? literalFromValue(tableRef.scope, range.upper.value, orRangeColType));
			}
			rangeOps.push(parts.join(':'));
		}

		const orRangeConstraints: { constraint: IndexConstraint; argvIndex: number }[] = seekKeys.map((_sk, i) => ({
			constraint: { iColumn: orRangeConstraint.columnIndex, op: IndexConstraintOp.GE, usable: true },
			argvIndex: i + 1,
		}));

		const fi = makeIndexFilterInfo(
			filterInfo, tableRef.tableSchema, accessPlan, idxStrName, 'multiRangeSeek', orRangeConstraints,
			new Map([['rangeCount', String(ranges.length)], ['rangeOps', rangeOps.join(',')]]),
		);

		log('Using index multi-range seek on %s (%d ranges)', physicalIndexName, ranges.length);
		return makeIndexSeek(
			tableRef,
			fi,
			physicalIndexName,
			seekKeys,
			true,
			providesOrdering,
			accessPlan.cost,
			advertisement,
		);
	}

	// Ordering-only index scan
	if (providesOrdering) {
		const orderingIndexName = accessPlan.orderingIndexName ?? physicalIndexName;
		const orderingIdxStr = orderingIndexName === PRIMARY_PHYSICAL_INDEX_NAME ? PRIMARY_INDEX_NAME : orderingIndexName;
		log('Using index scan (ordering provided by %s)', orderingIndexName);

		const orderingFilterInfo = makeOrderedScanFilterInfo(filterInfo, tableRef.tableSchema, accessPlan, orderingIdxStr);

		return new IndexScanNode(
			tableRef.scope,
			tableRef,
			orderingFilterInfo,
			orderingIndexName,
			providesOrdering,
			accessPlan.cost,
			advertisement,
			undefined,
			false,
			orderingLoadBearing,
		);
	}

	// Fall back to sequential scan
	log('Using sequential scan (index %s: no usable seek/range constraints)', physicalIndexName);
	return createPlanSeqScan(tableRef, accessPlan, filterInfo);
}

/**
 * Legacy physical node selection for backward compatibility when module
 * doesn't provide indexName/seekColumnIndexes (PK-based heuristics).
 */
function selectPhysicalNodeLegacy(
	tableRef: TableReferenceNode,
	accessPlan: BestAccessPlanResult,
	constraints: PlannerPredicateConstraint[],
	filterInfo: FilterInfo,
	providesOrdering: { column: number; desc: boolean }[] | undefined,
	consumed: ConsumedSet,
	orderingLoadBearing = false,
): RelationalPlanNode {
	const advertisement = extractAdvertisement(accessPlan);
	const honorsCollatedRangeBounds = accessPlan.honorsCollatedRangeBounds === true;
	// Analyze the access plan to determine node type
	const handledByCol = handledSingleColumns(accessPlan, constraints);
	// Every '=' constraint, handled or not: an unhandled one still makes a sound seek key
	// (grow-retrieve keeps it in the residual), so it may complete a PK cover.
	const eqConstraints = constraints.filter(c => c.op === '=');
	const hasEqualityConstraints = eqConstraints.length > 0;
	const hasRangeConstraints = constraints.some(c => ['>', '>=', '<', '<='].includes(c.op) && handledByCol.has(c.columnIndex));

	const maybeRows = accessPlan.rows || 0;
	const pkCols = tableRef.tableSchema.primaryKeyDefinition ?? [];
	// FIRST '=' per column, matching the positional contract the index-aware path and
	// `docs/module-authoring.md` state. Keeping the last would seek on a constraint a
	// module claiming positionally never expected to be consumed.
	const eqByCol = new Map<number, PlannerPredicateConstraint>();
	for (const c of eqConstraints) if (!eqByCol.has(c.columnIndex)) eqByCol.set(c.columnIndex, c);
	const coversPk = pkCols.length > 0 && pkCols.every(pk => eqByCol.has(pk.index));
	const treatAsHandledPk = coversPk && pkCols.every(pk => handledByCol.has(pk.index) || eqByCol.has(pk.index));

	if ((hasEqualityConstraints && coversPk || treatAsHandledPk) && maybeRows <= 10) {
		// Every arm below returns, consuming the per-PK-column equality — as a seek
		// key, or (on a collation decline) as the residual re-applied above the scan.
		for (const pk of pkCols) consumed.add(eqByCol.get(pk.index)!);

		// A literal NULL in any PK column makes the point-seek UNKNOWN ⇒ no row can
		// match. Emit an empty result instead of a doomed seek (mirrors the
		// index-aware path; the scan-layer runtime guard covers the dynamic case).
		if (pkCols.some(pk => {
			const c = eqByCol.get(pk.index);
			return c !== undefined && isLiteralNullComparison(c);
		})) {
			log('PK equality seek has a literal NULL key — using empty result (legacy)');
			return createEmptyResultNode(tableRef);
		}

		// Collation-cover: a PK seek whose column collation differs from the
		// predicate's effective collation over/under-fetches. Keep the seek + residual
		// for a coarser PK collation; decline to a scan + residual otherwise.
		const cover = classifyCollationCover(
			pkCols.map(pk => ({ colIdx: pk.index, constraint: eqByCol.get(pk.index)! })),
			primaryKeyCollationLookup(tableRef.tableSchema),
			honorsCollatedRangeBounds,
		);
		if (!cover.useIndex) {
			log('Declining PK index seek (collation mismatch) — sequential scan + residual (legacy)');
			const scan = createSeqScan(tableRef);
			return cover.residual ? new FilterNode(tableRef.scope, scan, cover.residual) : scan;
		}

		const seekKeys: ScalarPlanNode[] = pkCols.map(pk =>
			equalitySeekKey(tableRef.scope, eqByCol.get(pk.index)!, columnScalarType(tableRef, pk.index))
		);

		const eqConstraints: { constraint: IndexConstraint; argvIndex: number }[] = pkCols.map((pk, i) => ({
			constraint: { iColumn: pk.index, op: IndexConstraintOp.EQ, usable: true },
			argvIndex: i + 1,
		}));
		const fi = makeIndexFilterInfo(
			filterInfo, tableRef.tableSchema, accessPlan, PRIMARY_INDEX_NAME, 'eqSeek', eqConstraints,
		);

		log('Using index seek on primary key (legacy)');
		const pkSeek = makeIndexSeek(
			tableRef,
			fi,
			'primary',
			seekKeys,
			false,
			providesOrdering,
			accessPlan.cost,
			advertisement,
		);
		return withCoverResidual(tableRef, pkSeek, cover);
	}

	const rangeCols = constraints
		.filter(c => ['>', '>=', '<', '<='].includes(c.op) && handledByCol.has(c.columnIndex))
		.sort((a, b) => a.columnIndex - b.columnIndex);
	const primaryFirstCol = (tableRef.tableSchema.primaryKeyDefinition?.[0]?.index) ?? (rangeCols[0]?.columnIndex ?? 0);
	const lower = rangeCols.find(c => c.columnIndex === primaryFirstCol && (c.op === '>' || c.op === '>='));
	const upper = rangeCols.find(c => c.columnIndex === primaryFirstCol && (c.op === '<' || c.op === '<='));

	// A PK range seek needs at least one bound on the LEADING PK column: seek keys are
	// positional and the runtime walks the primary key. When every handled range sits on
	// a later PK column there is nothing to seek with, and a zero-key `IndexSeekNode`
	// would be a full index walk dressed up as a seek. Decline instead — the claimed
	// range comes back as a residual via `reattachUnconsumedConstraints`.
	if (hasRangeConstraints && (lower || upper)) {
		// Both arms below return, consuming the first lower/upper bound on the leading
		// PK column — as seek bounds, or (on a collation decline) as the scan residual.
		if (lower) consumed.add(lower);
		if (upper) consumed.add(upper);

		// Collation-cover: a PK range seek under a mismatched collation reorders the
		// walked window, so decline to a scan + residual on any mismatch.
		{
			const coverConstraints: ConsumedConstraint[] = [];
			if (lower) coverConstraints.push({ colIdx: primaryFirstCol, constraint: lower });
			if (upper) coverConstraints.push({ colIdx: primaryFirstCol, constraint: upper });
			const cover = classifyCollationCover(coverConstraints, primaryKeyCollationLookup(tableRef.tableSchema), honorsCollatedRangeBounds);
			if (!cover.useIndex) {
				log('Declining PK range seek (collation mismatch) — sequential scan + residual (legacy)');
				const scan = createSeqScan(tableRef);
				return cover.residual ? new FilterNode(tableRef.scope, scan, cover.residual) : scan;
			}
		}

		const seekKeys: ScalarPlanNode[] = [];
		const rangeConstraints: { constraint: IndexConstraint; argvIndex: number }[] = [];

		let argv = 1;
		const primaryFirstColType = columnScalarType(tableRef, primaryFirstCol);
		if (lower) {
			rangeConstraints.push({ constraint: { iColumn: primaryFirstCol, op: opToIndexOp(lower.op as RangeOp), usable: true }, argvIndex: argv });
			seekKeys.push(rangeSeekKey(tableRef.scope, lower, primaryFirstColType));
			argv++;
		}
		if (upper) {
			rangeConstraints.push({ constraint: { iColumn: primaryFirstCol, op: opToIndexOp(upper.op as RangeOp), usable: true }, argvIndex: argv });
			seekKeys.push(rangeSeekKey(tableRef.scope, upper, primaryFirstColType));
			argv++;
		}

		const fi = makeIndexFilterInfo(
			filterInfo, tableRef.tableSchema, accessPlan, PRIMARY_INDEX_NAME, 'rangeSeek', rangeConstraints,
		);

		log('Using index seek (range) on primary key (legacy)');
		return makeIndexSeek(
			tableRef,
			fi,
			'primary',
			seekKeys,
			true,
			providesOrdering,
			accessPlan.cost,
			advertisement,
		);
	}

	if (providesOrdering) {
		const indexName = accessPlan.orderingIndexName ?? PRIMARY_PHYSICAL_INDEX_NAME;
		log('Using index scan (ordering provided by %s)', indexName);

		const indexIdxStr = indexName === PRIMARY_PHYSICAL_INDEX_NAME ? PRIMARY_INDEX_NAME : indexName;
		const orderingFilterInfo = makeOrderedScanFilterInfo(filterInfo, tableRef.tableSchema, accessPlan, indexIdxStr);

		return new IndexScanNode(
			tableRef.scope,
			tableRef,
			orderingFilterInfo,
			indexName,
			providesOrdering,
			accessPlan.cost,
			advertisement,
			undefined,
			false,
			orderingLoadBearing,
		);
	}

	log('Using sequential scan (no beneficial index access)');
	return createPlanSeqScan(tableRef, accessPlan, filterInfo);
}

/**
 * The sequential scan an arm falls back to when the module's plan drives no index walk.
 *
 * Refuses a plan whose `indexDescriptor` claims a REVERSED walk: that claim is how a
 * module serves a descending ordering from an ascending index, so a Sort above may already
 * have been deleted on its word, and a forward table scan would return the rows in the
 * wrong order. A module that reverses must also claim the ordering, which routes to the
 * ordering arm instead. An engine-side decline (collation) builds its own scan and is not
 * affected: there the claim never survived to delete a Sort (`orderingClaimSurvivesCollation`).
 */
function createPlanSeqScan(tableRef: TableReferenceNode, accessPlan: BestAccessPlanResult, filterInfo: FilterInfo): SeqScanNode {
	if (accessPlan.indexDescriptor?.reverse === true) {
		quereusError(
			`Access plan for table '${tableRef.tableSchema.name}' claims a reversed walk of index `
			+ `'${accessPlan.indexDescriptor.name}' but drives no index access`,
			StatusCode.INTERNAL,
		);
	}
	return createSeqScan(tableRef, filterInfo, accessPlan.cost);
}

/**
 * Create a sequential scan node
 */
function createSeqScan(tableRef: TableReferenceNode, filterInfo?: FilterInfo, cost?: number): SeqScanNode {
	// `??`: a measured 0 (analyzed or observed empty) is relayed as 0; 1000 stands in only for
	// a table nobody measured. No one-row floor is needed for the cost: `seqScanCost(0)` is
	// `SEQ_SCAN_BASE`, never zero, so an empty table's scan still costs something.
	const tableRows = tableRef.estimatedRows ?? 1000;
	const scanCost = cost ?? seqScanCost(tableRows);

	// Create default FilterInfo if not provided
	const effectiveFilterInfo = filterInfo ?? makeFullScanFilterInfo(scanCost, tableRows);

	const seqScan = new SeqScanNode(
		tableRef.scope,
		tableRef,
		effectiveFilterInfo,
		scanCost
	);

	return seqScan;
}

/**
 * The columns carrying a handled single-column filter. The per-column role pickers read this:
 * a column the module claims any filter on has its first filter of each role seeked (the
 * positional contract in docs/module-authoring.md). A `TUPLE_IN` is left out: it pins columns
 * other than its `columnIndex`, so {@link pickSeekEquality} reads its own handled flag instead.
 */
function handledSingleColumns(accessPlan: BestAccessPlanResult, constraints: readonly PlannerPredicateConstraint[]): Set<number> {
	const handled = new Set<number>();
	constraints.forEach((c, i) => {
		if (accessPlan.handledFilters[i] === true && c.op !== 'TUPLE_IN') handled.add(c.columnIndex);
	});
	return handled;
}

/** An `=`, or an `IN` with a non-empty literal-or-placeholder list. */
function isSingleColumnSeekEquality(c: PlannerPredicateConstraint): boolean {
	return c.op === '=' || (c.op === 'IN' && Array.isArray(c.value) && (c.value as unknown[]).length > 0);
}

/**
 * The constraint an equality seek on `colIdx` keys on: the FIRST constraint filling the
 * equality role on that column, which is the pick `resolveEqualityPrefix` makes for a module.
 * An `=` or `IN` qualifies when its column carries a handled filter (the long-standing
 * positional contract); a `TUPLE_IN` only when it is handled itself. A module that does not
 * know `TUPLE_IN` leaves it unclaimed, and it must then be invisible here, so the column's
 * own `=` / `IN` is seeked exactly as before the op existed.
 */
function pickSeekEquality(
	constraints: readonly PlannerPredicateConstraint[],
	handledFilters: readonly boolean[],
	handledByCol: ReadonlySet<number>,
	colIdx: number,
): PlannerPredicateConstraint | undefined {
	return constraints.find((c, i) => c.op === 'TUPLE_IN'
		? handledFilters[i] === true && fillsEqualityRoleOn(c, colIdx)
		: c.columnIndex === colIdx && handledByCol.has(colIdx) && isSingleColumnSeekEquality(c));
}

/**
 * Whether the seek keys on every column `c` constrains. Always true for a single-column
 * equality; for a `TUPLE_IN`, true only when each of its columns is a seek column that picked
 * it. Otherwise the seek runs the tuples projected onto the columns it did pick, a superset.
 */
function seeksWholly(c: PlannerPredicateConstraint, eqBySeekCol: ReadonlyMap<number, PlannerPredicateConstraint>): boolean {
	return c.op !== 'TUPLE_IN' || (c.tupleColumns ?? []).every(col => eqBySeekCol.get(col) === c);
}

/**
 * One independent source of seek-key components for a composite multi-seek: a single column's
 * `=` / `IN` values, or a `TUPLE_IN`'s tuples projected onto the seek columns that picked it.
 * The seek keys are the cartesian product over dimensions, so a lone `TUPLE_IN` yields exactly
 * its tuples, never the cross product of its columns' values.
 */
interface SeekDimension {
	/** The positions in the seek tuple (indexes into the seek columns) this dimension fills, ascending. */
	readonly positions: readonly number[];
	readonly members: readonly SeekDimensionMember[];
	/** Every component of every member is a plan-time literal. */
	readonly literal: boolean;
}

/** One choice a dimension offers, its components parallel to {@link SeekDimension.positions}. */
interface SeekDimensionMember {
	/** Plan-time value per component; undefined where the component is not a literal. */
	readonly values: readonly (SqlValue | undefined)[];
	/** Value expression per component, where the constraint supplies one. */
	readonly exprs: readonly (ScalarPlanNode | undefined)[];
}

/** The dimension a single-column equality at seek position `pos` contributes. */
function columnDimension(tableRef: TableReferenceNode, c: PlannerPredicateConstraint, pos: number, colIdx: number): SeekDimension {
	if (c.op === 'IN' && Array.isArray(c.value) && (c.value as unknown[]).length > 1) {
		const values = c.value as unknown as SqlValue[];
		const exprs = Array.isArray(c.valueExpr) ? c.valueExpr : undefined;
		return {
			positions: [pos],
			members: values.map((v, i) => ({ values: [v], exprs: [exprs?.[i]] })),
			literal: exprs === undefined,
		};
	}
	// A single equality value: seek on the same key a single-column equality seek uses.
	// Hand-rolling the `valueExpr` shape dispatch here once missed the scalar `= ?` shape,
	// seeking on Literal(undefined), which the runtime's NULL-key skip drops.
	const val = c.op === 'IN' && Array.isArray(c.value) ? (c.value as unknown as SqlValue[])[0] : c.value as SqlValue;
	return {
		positions: [pos],
		members: [{ values: [val], exprs: [equalitySeekKey(tableRef.scope, c, columnScalarType(tableRef, colIdx))] }],
		literal: c.valueExpr === undefined,
	};
}

/**
 * The dimension a `TUPLE_IN` contributes: its tuples, projected onto the seek columns that
 * picked it. A tuple with a literal NULL anywhere — projected or not — matches nothing, so it
 * is dropped here; a NULL bound at run time is left to the scan layer's NULL-key skip.
 */
function tupleInDimension(
	c: PlannerPredicateConstraint,
	seekCols: readonly number[],
	eqBySeekCol: ReadonlyMap<number, PlannerPredicateConstraint>,
): SeekDimension {
	const positions = seekCols.flatMap((col, pos) => eqBySeekCol.get(col) === c ? [pos] : []);
	const components = positions.map(pos => c.tupleColumns!.indexOf(seekCols[pos]));
	const members: SeekDimensionMember[] = [];
	c.tuples!.forEach((tuple, k) => {
		if (tuple.some(v => v === null)) return;
		members.push({
			values: components.map(t => tuple[t]),
			exprs: components.map(t => c.tupleValueExprs?.[k]?.[t]),
		});
	});
	return { positions, members, literal: members.every(m => m.values.every(v => v !== undefined)) };
}

/** The dimensions an all-equality seek's keys are built from, one per distinct picked constraint. */
function seekDimensions(
	tableRef: TableReferenceNode,
	seekCols: readonly number[],
	eqBySeekCol: ReadonlyMap<number, PlannerPredicateConstraint>,
): SeekDimension[] {
	const dimensions: SeekDimension[] = [];
	const seen = new Set<PlannerPredicateConstraint>();
	seekCols.forEach((colIdx, pos) => {
		const c = eqBySeekCol.get(colIdx)!;
		if (seen.has(c)) return;
		seen.add(c);
		dimensions.push(c.op === 'TUPLE_IN'
			? tupleInDimension(c, seekCols, eqBySeekCol)
			: columnDimension(tableRef, c, pos, colIdx));
	});
	return dimensions;
}

/** Lay one member of each dimension into a seek tuple, each component at its dimension's position. */
function assembleSeekTuple<T>(
	dimensions: readonly SeekDimension[],
	combo: readonly SeekDimensionMember[],
	seekWidth: number,
	component: (member: SeekDimensionMember, j: number, pos: number) => T,
): T[] {
	const tuple = new Array<T>(seekWidth);
	dimensions.forEach((d, di) => d.positions.forEach((pos, j) => { tuple[pos] = component(combo[di], j, pos); }));
	return tuple;
}

/**
 * The flattened seek keys of a composite multi-seek (`keyCount` tuples, one value per seek
 * column each), or undefined when no key can match.
 *
 * When every dimension is literal the keys are reduced at plan time — NULL-bearing tuples
 * dropped, duplicates collapsed — so `inCount` reports the seeks actually performed. Otherwise
 * the raw product is kept and the scan layer's NULL-key skip, equal-adjacent-key skip and
 * primary-key dedup are authoritative.
 */
function compositeSeekKeys(
	tableRef: TableReferenceNode,
	seekCols: readonly number[],
	eqBySeekCol: ReadonlyMap<number, PlannerPredicateConstraint>,
): { seekKeys: ScalarPlanNode[]; keyCount: number } | undefined {
	const dimensions = seekDimensions(tableRef, seekCols, eqBySeekCol);
	const seekWidth = seekCols.length;
	const columnTypes = seekCols.map(colIdx => columnScalarType(tableRef, colIdx));
	const combos = cartesianProduct(dimensions.map(d => [...d.members]));

	if (dimensions.every(d => d.literal)) {
		const tuples = reduceLiteralSeekTuples(combos.map(combo =>
			assembleSeekTuple(dimensions, combo, seekWidth, (m, j) => m.values[j] as SqlValue)));
		if (tuples.length === 0) return undefined;
		return {
			seekKeys: tuples.flatMap(tuple => tuple.map((v, pos) => literalFromValue(tableRef.scope, v, columnTypes[pos]))),
			keyCount: tuples.length,
		};
	}

	if (combos.length === 0) return undefined;
	return {
		seekKeys: combos.flatMap(combo => assembleSeekTuple(dimensions, combo, seekWidth, (m, j, pos) =>
			m.exprs[j] ?? literalFromValue(tableRef.scope, m.values[j] as SqlValue, columnTypes[pos]))),
		keyCount: combos.length,
	};
}

/** Compute the cartesian product of an array of arrays */
function cartesianProduct<T>(arrays: T[][]): T[][] {
	return arrays.reduce<T[][]>(
		(acc, arr) => acc.flatMap(combo => arr.map(v => [...combo, v])),
		[[]],
	);
}

type RangeOp = '>' | '>=' | '<' | '<=';

function opToIndexOp(op: RangeOp): IndexConstraintOp {
	switch (op) {
		case '>': return IndexConstraintOp.GT;
		case '>=': return IndexConstraintOp.GE;
		case '<': return IndexConstraintOp.LT;
		case '<=': return IndexConstraintOp.LE;
	}
}

/**
 * Rebuild a seek-key literal from a constraint's plan-time value.
 *
 * `columnType` (the constrained column's declared {@link ScalarType}) is threaded in
 * so the literal reports the column's logical type instead of one re-inferred from
 * the raw JS value. Inference cannot tell a JSON document from any other native
 * object, and before the JSON backstop in `LiteralNode.getType()` an object-valued
 * seek key raised `Unknown literal type object` outright. Mirrors what
 * `rule-sargable-range-rewrite.ts` does for its synthesized bounds.
 *
 * A NULL value keeps the inferred NULL_TYPE: the column's type would claim
 * `nullable: false` for a value that is exactly null.
 */
function literalFromValue(scope: Scope, value: SqlValue, columnType?: ScalarType): LiteralNode {
	const lit: AST.LiteralExpr = { type: 'literal', value };
	const explicitType: ScalarType | undefined = value !== null && columnType
		? { ...columnType, nullable: false, isReadOnly: true }
		: undefined;
	return new LiteralNode(scope, lit, explicitType);
}

/** Declared scalar type of a table column by index, for seek-key literal typing. */
function columnScalarType(tableRef: TableReferenceNode, colIdx: number): ScalarType | undefined {
	return tableRef.getType().columns[colIdx]?.type;
}

/**
 * Seek key for an equality / single-value-IN constraint. A single-element IN that
 * carries a dynamic value expression (parameter or correlated binding) reduces to
 * `col = <expr>`, so prefer that expression; otherwise use the inline `valueExpr`
 * (for `=`) or fall back to a literal of the constraint's plan-time value.
 *
 * Without the single-element-IN arm, an `in (?)` constraint — whose `valueExpr` is
 * an *array* of length 1 and whose `value[0]` is `undefined` for a bound param —
 * would seek on `Literal(undefined)` and degrade to a full-index walk (match-all).
 * See `tickets/complete/quereus-single-element-in-list-matches-all`.
 *
 * NOTE (array-valued scalar param): binding `in (?)` with an *array* value (params
 * `[[1,2]]`) is not IN-list expansion — the engine has no such concept. The seek key
 * is the parameter expression, so at runtime the array would compare unequal to every
 * scalar column value and the predicate would match *nothing*. This is now rejected
 * at bind time: the parameter is recognized as a scalar comparand on the *logical*
 * plan (before this rule folds the comparison into a seek) by
 * `collectScalarRequiredParams` (`planner/analysis/scalar-param-usage.ts`), and
 * `Statement.validateParameterTypes` throws `StatusCode.MISMATCH` when such a
 * parameter is bound to an array/object value.
 */
function equalitySeekKey(scope: Scope, c: PlannerPredicateConstraint, columnType?: ScalarType): ScalarPlanNode {
	if (c.op === 'IN' && Array.isArray(c.valueExpr) && c.valueExpr.length === 1) {
		return c.valueExpr[0];
	}
	if (c.valueExpr && !Array.isArray(c.valueExpr)) return c.valueExpr;
	const val = c.op === 'IN' && Array.isArray(c.value)
		? (c.value as unknown as SqlValue[])[0]
		: (c.value as SqlValue);
	return literalFromValue(scope, val, columnType);
}

/**
 * Seek key for a range bound (`<`, `<=`, `>`, `>=`): its dynamic value expression when it
 * has a single one (parameter or correlated binding), else a literal of its plan-time value.
 */
function rangeSeekKey(scope: Scope, c: PlannerPredicateConstraint, columnType?: ScalarType): ScalarPlanNode {
	return c.valueExpr && !Array.isArray(c.valueExpr)
		? c.valueExpr
		: literalFromValue(scope, c.value as SqlValue, columnType);
}

/**
 * Build an {@link IndexSeekNode} for `tableRef`, deriving the scope every call
 * site passed identically. The seek-key row-context invariant (OPT-061) is
 * enforced by the node's own constructor.
 */
function makeIndexSeek(
	tableRef: TableReferenceNode,
	filterInfo: FilterInfo,
	indexName: string,
	seekKeys: ScalarPlanNode[],
	isRange: boolean,
	providesOrdering: { column: number; desc: boolean }[] | undefined,
	cost: number,
	advertisement: AccessPathAdvertisement | undefined,
): IndexSeekNode {
	return new IndexSeekNode(
		tableRef.scope,
		tableRef,
		filterInfo,
		indexName,
		seekKeys,
		isRange,
		providesOrdering,
		cost,
		advertisement,
	);
}

/**
 * Build the canonical empty-relation leaf used when a predicate is provably
 * unsatisfiable (e.g. an IN-list whose literals are all NULL — every seek key
 * is skipped at runtime). Shared by the impossible-predicate optimization and
 * the literal-IN reduction below.
 */
function createEmptyResultNode(tableRef: TableReferenceNode): EmptyResultNode {
	return new EmptyResultNode(tableRef.scope, tableRef, makeEmptyFilterInfo(), 0);
}

/**
 * True when a comparison constraint resolves to a *literal* SQL NULL — `col = null`,
 * `col > null`, or single-value `col IN (null)` carrying no dynamic value expression. A
 * comparison with NULL is UNKNOWN under three-valued logic, so such a seek matches no
 * row; the planner emits an {@link createEmptyResultNode} instead of a doomed
 * seek (mirrors the all-NULL IN-list reduction in {@link reduceLiteralSeekValues}).
 *
 * A dynamic single `valueExpr` (parameter/correlated binding) is deliberately NOT
 * treated as literal: its NULL-ness is unknown at plan time and is handled by the
 * scan-layer runtime guard (`seekKeyHasNull`) instead. This mirrors the
 * literal-vs-dynamic discrimination used where `seekKeys` are materialized
 * (`c.valueExpr && !Array.isArray(c.valueExpr)` ⇒ dynamic). A dynamic single-value
 * `IN (?)` carries an *array* `valueExpr` and an `undefined` placeholder value, so
 * the effective-value check below also rejects it.
 */
function isLiteralNullComparison(c: PlannerPredicateConstraint): boolean {
	if (c.valueExpr && !Array.isArray(c.valueExpr)) return false;
	const val = c.op === 'IN' && Array.isArray(c.value)
		? (c.value as unknown as SqlValue[])[0]
		: (c.value as SqlValue);
	return val === null;
}

/**
 * Reduce a list of *literal* IN seek values to the effective distinct, non-null
 * set, so the multi-seek's advertised `inCount` matches the number of seeks the
 * runtime actually performs. Mirrors the runtime set-membership semantics in
 * `scan-layer.ts`: a NULL seek key contributes no match (skipped), and duplicate
 * seek keys collapse.
 *
 * This is a strict *subset* of the runtime dedup — it only collapses values that
 * are equal under the default binary comparator, since the column's collation is
 * unknown at plan time. The runtime remains the authority and may collapse
 * further (e.g. NOCASE case-variants that hit the same index entry). Literal-only:
 * dynamic/parameter seek values are never reduced here.
 */
function reduceLiteralSeekValues(values: readonly SqlValue[]): SqlValue[] {
	const result: SqlValue[] = [];
	for (const v of values) {
		if (v === null) continue;
		if (result.some(kept => compareSqlValues(kept, v) === 0)) continue;
		result.push(v);
	}
	return result;
}

/**
 * Composite analogue of {@link reduceLiteralSeekValues}: drop any cross-product
 * tuple with a NULL component (mirrors `scan-layer.ts`'s `seekKeyHasNull` for
 * row-value seeks — a NULL component makes the comparison NULL ⇒ no match) and
 * collapse duplicate tuples. Tuples are compared componentwise under the default
 * binary comparator; literal-only, same subset rationale as the scalar case.
 */
function reduceLiteralSeekTuples(tuples: readonly SqlValue[][]): SqlValue[][] {
	// NOTE: pairwise dedup, quadratic in the key count; key-list ORs now feed it hundreds of
	// tuples (512 planned no slower than the bound form). If it shows in planning profiles,
	// sort under compareSqlValues and drop adjacent equals.
	const result: SqlValue[][] = [];
	for (const tuple of tuples) {
		if (tuple.some(v => v === null)) continue;
		const isDup = result.some(kept =>
			kept.length === tuple.length && kept.every((kv, i) => compareSqlValues(kv, tuple[i]) === 0)
		);
		if (isDup) continue;
		result.push(tuple);
	}
	return result;
}

// ---------------------------------------------------------------------------
// Collation-cover analysis
//
// An IndexSeek over a secondary index (or PK) whose per-column collation differs
// from a predicate's effective comparison collation is NOT a complete substitute
// for that predicate. A NOCASE index seek for a BINARY `name = 'BOB'`, for
// instance, returns every NOCASE-equal entry (`'BOB'` AND `'Bob'`) — so the
// access path must either keep the seek and re-apply the predicate as a residual
// (when the index over-fetches a provable superset) or decline the seek and fall
// back to a scan + residual (when the index under-fetches or a range mismatch
// reorders the walked window). See `index-collation-mismatch-residual-filter`.
// ---------------------------------------------------------------------------

/**
 * Per-seek-constraint classification of how an index column's collation relates
 * to the predicate's effective comparison collation. See {@link classifyConstraintCover}.
 *
 * - `MATCH`           — collations equal; the seek fully satisfies the predicate.
 * - `COARSER_SAFE`    — equality op whose index collation is a provable superset of
 *                       the predicate's (BINARY predicate over a non-BINARY index):
 *                       the seek over-fetches a superset, so a residual recovers the
 *                       exact matches.
 * - `MISMATCH_UNSAFE` — anything else (a finer index that under-fetches, or any
 *                       range-bound mismatch that reorders the walked window): the
 *                       seek cannot be made correct with a residual.
 */
type CollationCover = 'MATCH' | 'COARSER_SAFE' | 'MISMATCH_UNSAFE';

/** A constraint consumed by a seek, paired with the table column index it seeks. */
interface ConsumedConstraint {
	colIdx: number;
	constraint: PlannerPredicateConstraint;
	/** The comparison's collation on `colIdx` when it is not `constraint.collation` (a `TUPLE_IN`'s later columns). */
	collation?: string;
	/**
	 * Judge this constraint by the range rule although its operator is an equality. Only ever
	 * stricter: the range rule accepts a subset of what the equality rule accepts and never
	 * answers `COARSER_SAFE`. There is no converse — a range operator cannot take the
	 * equality rule. Set by {@link moduleSeekCover}, whose module compares each listed filter
	 * inside an index the engine may not be able to describe.
	 */
	rule?: 'range';
}

/** True for the operators that pin a column to one value: `=`, `IN` and `TUPLE_IN`. */
function isEqualityOp(op: ConstraintOp): boolean {
	return op === '=' || op === 'IN' || op === 'TUPLE_IN';
}

/**
 * The leaf a seek arm built, with `cover`'s residual re-applied above it when the index
 * over-fetches a provable superset (a `COARSER_SAFE` equality). Callers must have checked
 * `cover.useIndex`; a decline scans instead and re-applies every consumed constraint.
 */
function withCoverResidual(
	tableRef: TableReferenceNode,
	leaf: RelationalPlanNode,
	cover: CollationCoverDecision,
): RelationalPlanNode {
	return cover.residual ? new FilterNode(tableRef.scope, leaf, cover.residual) : leaf;
}

/** Aggregate cover decision for a seek's consumed constraints. */
interface CollationCoverDecision {
	/** Whether the index seek may still be used (true) or must fall back to a scan (false). */
	useIndex: boolean;
	/** Residual predicate to re-apply above the leaf, or undefined when none is needed. */
	residual?: ScalarPlanNode;
	/** The constraints whose source expressions `residual` re-applies (empty when there is none). */
	residualConstraints: readonly PlannerPredicateConstraint[];
}

/**
 * The normalized collation of each key column of the index `indexName` names, keyed by
 * table column index, or undefined when the index cannot be resolved. The index is found
 * through {@link resolveIndexDescriptor}, as every other consumer of the plan finds it, so
 * a module's descriptor or a differently-cased name describes the same index here. The
 * engine's primary-key descriptor copies `primaryKeyDefinition[].collation`, which
 * registration holds equal to the column's (`assertPrimaryKeyCollationsMatchColumns`).
 */
function resolveIndexKeyCollations(
	tableSchema: TableSchema,
	accessPlan: BestAccessPlanResult,
	indexName: string,
): ReadonlyMap<number, string> | undefined {
	const index = resolveIndexDescriptor(tableSchema, accessPlan, indexName);
	if (!index) return undefined;
	return new Map(index.keyColumns.map(key =>
		[key.columnIndex, normalizeCollationName(key.collation ?? 'BINARY')]));
}

/**
 * Collation lookup for the key columns of `indexName`, the index a seek arm walks. Answers
 * undefined for a column of an index the engine cannot resolve, or one not in the index;
 * {@link classifyConstraintCover} treats that conservatively.
 */
function indexColumnCollationLookup(
	tableSchema: TableSchema,
	accessPlan: BestAccessPlanResult,
	indexName: string,
): (colIdx: number) => string | undefined {
	const collations = resolveIndexKeyCollations(tableSchema, accessPlan, indexName);
	return (colIdx: number) => collations?.get(colIdx);
}

/**
 * Whether the leaf this rule would build can deliver `accessPlan`'s ordering claim, as far
 * as collation decides it. A caller must ask before dropping a Sort on the claim's word.
 *
 * A module that ignores `PredicateConstraint.collation` takes any equality as pinning its
 * column to one value and skips that column when matching an index against the required
 * ordering. A predicate coarser than the index breaks that: `k = 'a' collate nocase` over a
 * BINARY `(k, r)` matches the two groups `'A'` and `'a'`, and `r` restarts in each. The same
 * mismatch makes the seek arms decline to a scan, which emits no claimed order at all. Both
 * bundled modules (memory and store) read the field and do not make this claim; this check
 * is the backstop for third-party modules that do not.
 *
 * Deliberately coarse: a mismatched equality on any column of the index disqualifies the
 * claim, even one past the columns the claim consumed. That costs one needless Sort in a
 * rare shape. A null test compares nothing under a collation, so it never bears on this.
 * An index the engine cannot resolve may hold any column under any collation, so every
 * bearing constraint is classified against an unknown collation, as the seek arms do.
 * `constraints` must be the array `handledFilters` is positional against.
 *
 * A module-listed seek (`moduleSeekFilters`) must also keep its seek: its listed filters
 * take a stricter collation rule than the equality lattice below ({@link moduleSeekCover}),
 * and a decline there builds a scan that emits no claimed order.
 *
 * Whether the ordered columns themselves sort as the index does is the module's to answer,
 * since it can see both collations: see `providesOrdering` in docs/module-authoring.md.
 */
export function orderingClaimSurvivesCollation(
	tableSchema: TableSchema,
	accessPlan: BestAccessPlanResult,
	constraints: readonly PlannerPredicateConstraint[],
): boolean {
	if (accessPlan.moduleSeekFilters !== undefined && !moduleSeekKeepsItsSeek(tableSchema, accessPlan, constraints)) {
		return false;
	}
	const keyCollations = resolveIndexKeyCollations(tableSchema, accessPlan, orderingClaimIndexName(accessPlan));
	const honorsCollatedRangeBounds = accessPlan.honorsCollatedRangeBounds === true;
	return constraints.every((c, i) => {
		if (c.op === 'IS NULL' || c.op === 'IS NOT NULL') return true;
		const isEquality = isEqualityOp(c.op);
		// A TUPLE_IN pins no column, so only its own seek bears on the claim: a mismatch
		// declines that seek to a scan, which emits no claimed order.
		const bearsOnClaim = isEquality && c.op !== 'TUPLE_IN' ? c.usable : accessPlan.handledFilters[i] === true;
		if (!bearsOnClaim) return true;
		return constrainedColumns(c).every(col => {
			if (keyCollations && !keyCollations.has(col)) return true;
			const indexColl = keyCollations?.get(col);
			return classifyConstraintCover(filterCollationOn(c, col), indexColl, isEquality, honorsCollatedRangeBounds) !== 'MISMATCH_UNSAFE';
		});
	});
}

/**
 * Whether {@link selectPhysicalNodeFromModuleSeek} would build its seek for `accessPlan`
 * rather than decline to a scan on collation. A malformed list answers false; the arm
 * throws on it.
 */
function moduleSeekKeepsItsSeek(
	tableSchema: TableSchema,
	accessPlan: BestAccessPlanResult,
	constraints: readonly PlannerPredicateConstraint[],
): boolean {
	if (moduleSeekFiltersProblem(constraints, accessPlan) !== undefined) return false;
	const listed = accessPlan.moduleSeekFilters!.map(i => constraints[i]);
	return moduleSeekCover(tableSchema, accessPlan, listed).useIndex;
}

/**
 * Whether the leaf for `accessPlan` is built from the module's named index
 * ({@link selectPhysicalNodeFromPlan}) rather than inferred from the primary key
 * ({@link selectPhysicalNodeLegacy}).
 */
function usesIndexAwarePath(accessPlan: BestAccessPlanResult): boolean {
	return accessPlan.indexName !== undefined && (accessPlan.seekColumnIndexes?.length ?? 0) > 0;
}

/**
 * The index whose collations decide {@link orderingClaimSurvivesCollation}: the one the
 * ordering arm of whichever physical-selection path builds the leaf would walk. The legacy
 * path walks the primary key unless the module named an ordering index; a module-listed
 * seek walks its `indexName`.
 */
function orderingClaimIndexName(accessPlan: BestAccessPlanResult): string {
	if (accessPlan.orderingIndexName !== undefined) return accessPlan.orderingIndexName;
	if (accessPlan.moduleSeekFilters !== undefined && accessPlan.indexName !== undefined) return accessPlan.indexName;
	return usesIndexAwarePath(accessPlan) ? accessPlan.indexName! : PRIMARY_INDEX_NAME;
}

/**
 * Build a collation lookup for primary-key columns (used by the legacy seek path,
 * which addresses the PK directly without a module-provided index identity).
 */
function primaryKeyCollationLookup(tableSchema: TableSchema): (colIdx: number) => string {
	return (colIdx: number): string =>
		normalizeCollationName(tableSchema.columns[colIdx]?.collation ?? 'BINARY');
}

/**
 * Cover relation for a single seek column. See {@link CollationCover}.
 *
 * `honorsCollatedRangeBounds` is the module's advertisement (off by default) that its
 * runtime filters range bounds under the index collation rather than BINARY; it gates
 * the non-BINARY range MATCH and is ignored for equality.
 *
 * `indexColl` undefined means the index's collation is unknown (an index the engine
 * cannot resolve, or a column the resolved index does not hold). Only one cover holds
 * under every collation: a BINARY equality, which over-fetches at worst. Anything else
 * may under-fetch or walk the wrong window.
 *
 * Exported for `rule-key-set-seek`, which applies the same equality lattice to its
 * runtime-materialized multi-seek (accepting MATCH and COARSER_SAFE, declining
 * MISMATCH_UNSAFE) rather than restating it.
 */
export function classifyConstraintCover(predColl: string, indexColl: string | undefined, isEquality: boolean, honorsCollatedRangeBounds: boolean): CollationCover {
	if (indexColl === undefined) {
		return isEquality && predColl === 'BINARY' ? 'COARSER_SAFE' : 'MISMATCH_UNSAFE';
	}
	if (isEquality) {
		if (predColl === indexColl) return 'MATCH';
		// BINARY equality ⟹ equal under any collation, so a non-BINARY index over-fetches
		// a superset that an equality residual can recover. NOCASE/RTRIM are mutually
		// incomparable and a finer index under-fetches — neither is salvageable.
		if (predColl === 'BINARY' && indexColl !== 'BINARY') {
			return 'COARSER_SAFE';
		}
		return 'MISMATCH_UNSAFE';
	}
	// Range (non-equality) seek. A BINARY-over-BINARY range always reproduces the
	// predicate. A collation-MATCHED non-BINARY range (predColl === indexColl ≠ BINARY)
	// reproduces it ONLY when the module's runtime filters the bounds — and
	// early-terminates the walk — under that same index collation; the in-memory vtab
	// does (`plan-filter.ts` / `scan-layer.ts`, threaded via `scan-plan.ts`), as does
	// the store (collation-aware post-fetch filter, `StoreTable.compareValues`), and both
	// advertise `honorsCollatedRangeBounds`, whereas a module that bound-filters BINARY
	// would under-fetch case/space variants. Any collation MISMATCH reorders the walked
	// window relative to the predicate's intended order and is never a recoverable
	// superset (unlike a COARSER_SAFE equality), so it always declines.
	if (predColl === indexColl && (predColl === 'BINARY' || honorsCollatedRangeBounds)) return 'MATCH';
	return 'MISMATCH_UNSAFE';
}

/**
 * Classify a seek's consumed constraints by the collation-cover relation and derive
 * an aggregate decision:
 *  - any `MISMATCH_UNSAFE` → decline the seek; the caller scans and re-applies the
 *    AND of *all* consumed constraints as a residual (so the scan stays filtered).
 *  - else all `MATCH` → use the seek with no residual.
 *  - else (some `COARSER_SAFE`) → use the seek but re-apply the AND of the
 *    `COARSER_SAFE` constraints as a residual to discard the over-fetched rows.
 *
 * Each constraint's OPERATOR selects its rule ({@link isEqualityOp}), so one call may mix
 * the two — a prefix-range seek passes its prefix equalities beside its trailing bounds and
 * each is judged as what it is. `ConsumedConstraint.rule` can force the range rule onto an
 * equality, never the other way round. Only an equality can be `COARSER_SAFE`: a coarser
 * index over-fetches a *superset* for an equality seek, whereas for a range bound a
 * collation mismatch reorders the index, so the walked window is not a superset and any
 * mismatch is `MISMATCH_UNSAFE`. `honorsCollatedRangeBounds` (the module's advertisement,
 * off by default) gates the collation-matched non-BINARY range MATCH; it is forwarded to
 * {@link classifyConstraintCover} and ignored for equality.
 */
function classifyCollationCover(
	consumed: ConsumedConstraint[],
	collationForColumn: (colIdx: number) => string | undefined,
	honorsCollatedRangeBounds: boolean
): CollationCoverDecision {
	const coarser: PlannerPredicateConstraint[] = [];
	let anyUnsafe = false;

	for (const { colIdx, constraint, collation, rule } of consumed) {
		const indexColl = collationForColumn(colIdx);
		const isEquality = rule !== 'range' && isEqualityOp(constraint.op);
		const cover = classifyConstraintCover(collation ?? constraint.collation, indexColl, isEquality, honorsCollatedRangeBounds);
		if (cover === 'COARSER_SAFE') {
			coarser.push(constraint);
		} else if (cover === 'MISMATCH_UNSAFE') {
			anyUnsafe = true;
		}
	}

	const reapplying = (constraints: readonly PlannerPredicateConstraint[]) => ({
		residual: combineResidualExpressions(constraints.map(c => c.sourceExpression)),
		residualConstraints: constraints,
	});
	if (anyUnsafe) {
		return { useIndex: false, ...reapplying(consumed.map(({ constraint }) => constraint)) };
	}
	if (coarser.length > 0) {
		return { useIndex: true, ...reapplying(coarser) };
	}
	return { useIndex: true, residualConstraints: [] };
}

/**
 * AND-combine residual `sourceExpression`s into one predicate, de-duplicating by
 * identity (a BETWEEN yields two constraints sharing one source node). Mirrors the
 * `combineParts`/`combineResiduals` shape in constraint-extractor.ts.
 *
 * Exported for consumers of {@link IndexSeekNode.pushedConstraints}, which need the
 * AND of the recorded `sourceExpression`s to re-apply as a `Filter` — same
 * de-duplication, so a BETWEEN comes back as its single `BetweenNode`.
 */
export function combineResidualExpressions(exprs: ScalarPlanNode[]): ScalarPlanNode | undefined {
	const unique: ScalarPlanNode[] = [];
	for (const e of exprs) {
		if (!unique.includes(e)) unique.push(e);
	}
	if (unique.length === 0) return undefined;
	let acc = unique[0];
	for (let i = 1; i < unique.length; i++) {
		const right = unique[i];
		const ast: AST.BinaryExpr = { type: 'binary', operator: 'AND', left: acc.expression, right: right.expression };
		acc = new BinaryOpNode(acc.scope, ast, acc, right);
	}
	return acc;
}
