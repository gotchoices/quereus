/**
 * Materialized-view maintenance — **plan builders**. The cost-gated builder that compiles
 * an MV body into a {@link MaintenancePlan} (the bounded-delta arms plus the full-rebuild
 * floor) and the residual-compile / source-stats helpers they share. Extracted from
 * database-materialized-views.ts as free functions over {@link MaterializedViewManagerContext};
 * the sole caller in the manager is `registerMaterializedView` → {@link buildMaintenancePlan}.
 */

import { QuereusError } from '../common/errors.js';
import { StatusCode, type SqlValue, type Row } from '../common/types.js';
import { BlockNode } from '../planner/nodes/block.js';
import { type Attribute, type PlanNode, type RowDescriptor, type ScalarPlanNode } from '../planner/nodes/plan-node.js';
import { ColumnReferenceNode, TableReferenceNode } from '../planner/nodes/reference.js';
import { AggregateFunctionCallNode } from '../planner/nodes/aggregate-function.js';
import { isAggregateFunctionSchema } from '../schema/function.js';
import type { AggregateArgBinding, AggregateDecomposition } from '../schema/function.js';
import { bindAggregateSchema } from '../func/registration.js';
import { PhysicalType, type LogicalType } from '../types/logical-type.js';
import { checkDeterministic } from '../planner/validation/determinism-validator.js';
import { emitPlanNode } from '../runtime/emitters.js';
import { EmissionContext } from '../runtime/emission-context.js';
import { Scheduler } from '../runtime/scheduler.js';
import { PlanNodeType } from '../planner/nodes/plan-node-type.js';
import { injectKeyFilterVariants, injectKeyFilterVariantsOnAll, type KeyedResidual, type KeyFilterTarget } from '../planner/analysis/key-filter.js';
import { collectTableReferences, relationBaseName, relationKeyOf } from '../planner/analysis/relation-key.js';
import { keysOf, isUnique } from '../planner/util/fd-utils.js';
import { extractEquiPairs } from '../planner/rules/join/equi-pair-extractor.js';
import type { JoinNode, JoinType } from '../planner/nodes/join-node.js';
import { deriveCoarsenedBackingKey, resolveValuePreservingSourceCol } from '../planner/analysis/coarsened-key.js';
import { proveOneToOneJoin } from '../planner/analysis/coverage-prover.js';
import { CapabilityDetectors } from '../planner/framework/characteristics.js';
import {
	selectMaintenanceStrategy,
	isFullRebuildPathological,
	seqScanCost,
	filterCost,
	projectCost,
	type MaintenanceSourceStats,
	type MaintenanceStrategy,
} from '../planner/cost/index.js';
import { tryResolveBackingHost } from '../runtime/emit/materialized-view-helpers.js';
import { collectSemanticDependencies } from '../planner/analysis/semantic-dependencies.js';
import type { CompiledPredicate } from '../vtab/memory/utils/predicate.js';
import type { MaintainedTableSchema } from '../schema/derivation.js';
import type { TableSchema } from '../schema/table.js';
import { columnNeverNullOnRead } from '../vtab/capabilities.js';
import type { Database } from './database.js';
import type * as AST from '../parser/ast.js';
import {
	findNonReplicableFunction,
	findNonReplicableCollation,
	findNonDeterministic,
	normalizeCollation,
	isBinaryCollation,
	findAggregate,
	containsNodeType,
	containsAnyJoin,
	countNodeType,
	countJoins,
	findTableFunctionCall,
	findLogicalJoin,
	collectProducingExprs,
	resolveTransitiveSourceCol,
	bodyWhereReferencesLookup,
	bodyWhereIsNonDeterministic,
	relationalAttributes,
	rootRelationalNode,
	cannotMaterialize,
	nonReplicableDerivationError,
	nonReplicableCollationDerivationError,
	isSingleRowEvaluable,
	compileSourceRowEvaluator,
	collectBodyFilters,
	compileFilterPredicate,
	type AggregateLike,
} from './database-materialized-views-analysis.js';
import type {
	MaterializedViewManagerContext,
	MaintenancePlan,
	FullRebuildPlan,
	BackingProjector,
	BackingPkColumn,
	DeltaAggregateColumn,
	DeltaAggregateDescriptor,
	DeltaDecomposeColumn,
} from './database-materialized-views-plans.js';
import type { CollationResolver } from '../types/logical-type.js';
import { BINARY_COLLATION, collationRefines } from '../util/comparison.js';

/** The MV's backing table — registered before any plan is built, so its absence is an
 *  internal error. */
function requireBackingTable(ctx: MaterializedViewManagerContext, mv: MaintainedTableSchema): TableSchema {
	const backing = ctx._findTable(mv.name, mv.schemaName);
	if (!backing) {
		throw new QuereusError(
			`Internal error: backing table '${mv.name}' for materialized view '${mv.name}' not found`,
			StatusCode.INTERNAL,
		);
	}
	return backing;
}

/** Fallback source row estimate when the StatsProvider has no count (mirrors the
 *  optimizer's naive default). Only feeds the create-time maintenance cost gate. */
const DEFAULT_SOURCE_ROWS = 1000;

/** Create-time estimate of the fraction of changes to a **tighten-only** (min/max) delta
 *  aggregate that retract (a delete / update-old-image) and so re-derive their group from
 *  the key-filtered residual instead of pure arithmetic. Feeds the `'delta-aggregate'` cost
 *  blend ({@link maintenanceCost}); kept well below 1 so an insert-dominated body still
 *  prefers the delta arm, yet non-zero so a tighten body costs more than a pure-group one. */
const DELTA_TIGHTEN_FALLBACK_RATIO = 0.25;

/**
 * Snapshot a backing table's physical primary key as the maintenance plans consume it: the
 * declared `(index, desc, collation)` triple plus the collation comparator that name resolves
 * to on this database. Every arm builds its `backingPkDefinition` through here, so the per-row
 * key comparisons in `database-materialized-views-apply.ts` never do a registry lookup — and
 * never silently degrade a custom collation to byte order.
 *
 * NOTE: this freezes the comparator into the plan. Re-registering a collation name with
 * `db.registerCollation(...)` after the plan was built leaves the plan on the old comparator
 * until the MV is re-registered — which any schema change does, but a bare `registerCollation`
 * does not. Same exposure as index comparators, which resolve once at table open; if that ever
 * needs fixing, fix it for both.
 *
 * NOTE: `resolver` throws on an unregistered collation name. Unreachable today — the memory
 * module rejects the backing `create` first — so this never converts a working `create
 * materialized view` into an error. If a backing host is ever added that tolerates an
 * unregistered name on a key column, this becomes the first site to throw, at plan-build time.
 */
function resolveBackingPkColumns(backing: TableSchema, resolver: CollationResolver): BackingPkColumn[] {
	return backing.primaryKeyDefinition.map(d => ({
		index: d.index,
		desc: d.desc,
		collation: d.collation,
		collationFn: d.collation ? resolver(d.collation) : BINARY_COLLATION,
	}));
}

/**
 * Rules suppressed while producing the `analyzed` body every arm classifies by plan
 * SHAPE. Only `join-predicate-pushdown` is on the list: it moves a single-side WHERE
 * conjunct into the join branch it constrains, which breaks two shape reads the
 * join-residual arm depends on — `bodyWhereReferencesLookup` (which finds the body
 * WHERE as `FilterNode`s at/above the join, and cannot see one absorbed into a branch's
 * `Retrieve` pipeline) and the coverage prover's inner-join no-row-loss precondition
 * (`resolveFullScanTableRef`, which requires the LOOKUP branch to expose `P`'s full row
 * set — a pushed `P`-side conjunct disqualifies it). Without this every WHERE-bearing
 * foreign-key join MV silently loses its upsert-only lookup side — to the candidate diff
 * (an extra `T` read per changed `P` key), or to the full-rebuild floor when that mode does
 * not fit (a whole-source rescan per write). Still correct either way.
 *
 * This constrains only the CLASSIFICATION input. Every residual the arms compile goes
 * back through the full `optimize()` pipeline (`compileResidual` /
 * `compileWholeBodyScheduler`), so the maintenance plans that actually run still get the
 * pushdown.
 *
 * NOTE: this list is a shape coupling, not a general escape hatch. Any FUTURE Structural
 * rule that relocates the body's WHERE relative to its join will break the same two shape
 * reads and belongs here too — the symptom is silent (bounded-delta arms degrade to the
 * full-rebuild floor, results stay correct), so the guard is
 * `test/incremental/maintenance-equivalence.spec.ts` § "join-residual partial-WHERE plan
 * selection", which asserts `plan.kind === 'join-residual'` directly. Making the two shape
 * reads see THROUGH a pushed predicate — so this list can go away — is
 * `backlog/debt-mv-shape-analysis-blind-to-pushed-predicates`.
 */
const ANALYSIS_DISABLED_RULES = { disabledRules: ['join-predicate-pushdown'] } as const;

/**
 * Build the row-time maintenance plan for an MV — **cost-gated, with a floor, never a
 * shape allowlist**. The builder tries to match a bounded-delta arm by shape
 * ({@link tryBuildBoundedDeltaArm}); a body that matches **none** falls through to the
 * always-correct {@link buildFullRebuildPlan} floor (re-evaluate the whole body, replace
 * the backing transactionally). **No body is rejected for its shape.** Only five
 * create-time rejections remain, all non-shape (docs/invariants.md MV-006):
 *  - a **non-deterministic** body without `pragma nondeterministic_schema` — a hard reject
 *    in the matched arm (so the arm-specific determinism diagnostic survives) or, for a
 *    body matching no arm, in the floor's whole-body determinism check;
 *  - a **bag** (no provable unique key) — the floor's `keysOf` reject (a duplicate-producing
 *    body usually fails the set contract earlier, at create-fill);
 *  - a body with **no relational output**;
 *  - a body that **reads no source table** (`select 42`) — the floor's `sourceBases` reject;
 *    there is no source to index the plan under and no write that could dirty it;
 *  - a **full-rebuild-only body over a source past the size threshold**
 *    ({@link isFullRebuildPathological}, the `materialized_view_rebuild_row_threshold` option).
 *    The one rejection that depends on `attachesBody`: the others hold for every registration,
 *    this one only for the statement that gives the table its body. A source outgrows the
 *    threshold by ordinary writes, and refusing a view that exists would stop maintaining it.
 *
 * The single source may itself be another MV's backing table (an MV-over-MV body):
 * `building/select.ts` rewrites a reference to `mv1` into a `TableReference` against
 * `mv1`'s backing table, so the source base is `mv1`'s backing base and the same checks
 * evaluate against the (keyed `memory`) backing schema unchanged. A write to `mv1` then
 * drives `mv2` via the cascade in {@link maintainRowTime}.
 *
 * Eligibility is a *cost choice* among the body's structurally-sound strategies
 * ({@link selectMaintenanceStrategy}): the bounded-delta arms are preferred by the argmin
 * cost gate, and full-rebuild is selected exactly when no bounded-delta arm is sound (an
 * empty sound set resolves to the floor) — so an existing eligible shape is unaffected.
 */
export function buildMaintenancePlan(ctx: MaterializedViewManagerContext, mv: MaintainedTableSchema, attachesBody = false): MaintenancePlan {
	const db = ctx as unknown as Database;
	// Analyze the MV's own body to compile maintenance; suppress the read-side
	// rewrite so the body stays over its SOURCE table, not re-pointed at this
	// MV's backing (which the maintenance plan is what keeps consistent).
	const { built, analyzed } = db.schemaManager.withSuppressedMaterializedViewRewrite(() => {
		// Home-schema path: the body's unqualified names resolve next to the MV,
		// independent of the session's schema path at (re)registration time.
		const { plan } = ctx._buildPlan([mv.derivation.selectAst as AST.Statement], undefined, db._homeSchemaPath(mv.schemaName));
		return { built: plan, analyzed: ctx.optimizer.optimizeForAnalysis(plan, db, ANALYSIS_DISABLED_RULES) as BlockNode };
	});

	// Replicable-determinism gate — host-conditional, inert by default. A backing host
	// whose backing replicates across peers (the sync-store) sets
	// `requiresReplicableDerivations` so a platform-dependent UDF or collation cannot
	// diverge peers. Checked here — after `analyzed`, before arm selection — so it applies
	// regardless of which maintenance arm wins, over the analyzed plan the determinism
	// gate walks plus the built plan it was folded from (nested calls, WHERE / GROUP BY /
	// aggregate-arg / TVF-arg positions all reached). It sits NEXT TO, not in place of, the determinism gate: the two are
	// orthogonal, so this is NOT lifted by `pragma nondeterministic_schema`. A memory/store
	// host leaves the flag undefined ⇒ this block is skipped ⇒ zero behavior change.
	// Idempotent (same body ⇒ same verdict), so it is also desirable on re-register /
	// catalog import: a tampered catalog cannot smuggle a non-replicable body past a
	// demanding host. Two gates of the same shape: a non-replicable FUNCTION (which the
	// body walk's function-bearing nodes carry) and a non-replicable COLLATION (which rides
	// each scalar node's resolved type plus the backing key's declared collations).
	// Resolve the host LENIENTLY: at the create-time gate registration of an
	// `alter table … set maintained` attach, a module that materializes its durable
	// backing late (lamina's `ensureBackingForAttach`, after this gate) has no host
	// yet. The host is used here ONLY for the host-conditional, default-inert
	// `requiresReplicableDerivations` gate — a host that sets it (the synced-store
	// flavor) always exists by plan-build time, so skipping the gate when the host
	// is absent never lets a non-replicable body slip past. The reconcile resolves
	// the host for real, and the maintenance arms re-resolve it per use.
	const host = tryResolveBackingHost(db, mv);
	if (host?.requiresReplicableDerivations) {
		// The built plan too: constant folding evaluated a deterministic call on literals
		// (`f(1)`) on this peer and left only its value in `analyzed`.
		const deps = collectSemanticDependencies([built, analyzed]);
		const offendingFn = findNonReplicableFunction(deps);
		if (offendingFn) throw nonReplicableDerivationError(mv.name, offendingFn);
		const offendingCollation = findNonReplicableCollation(deps, mv, db);
		if (offendingCollation) throw nonReplicableCollationDerivationError(mv.name, offendingCollation);
	}

	// Try a bounded-delta arm; a shape that fits none falls through to the floor.
	const boundedDelta = tryBuildBoundedDeltaArm(ctx, mv, analyzed);
	// A residual arm additionally carries the whole-body scheduler — the per-statement
	// degrade-to-rebuild escape: when a statement's distinct affected-key count makes k
	// residual runs cost more than one rebuild (`shouldDegradeToRebuild`), the flush runs
	// this and applies a single `'replace-all'` diff instead. Compiled here (not per arm
	// builder) so the residual arms share one compilation site; inverse-projection
	// never degrades (always the cheapest arm) and the floor has its own bodyScheduler.
	// A scalar aggregate's builder already set it (its residual is the whole body).
	// NOTE: adds one whole-body optimize+emit per residual-MV (re)registration; if
	// registration latency ever matters (e.g. bulk catalog import), compile this lazily
	// on the first degrade instead.
	if (boundedDelta && boundedDelta.kind !== 'inverse-projection' && boundedDelta.kind !== 'full-rebuild') {
		boundedDelta.fullRebuildScheduler ??= compileWholeBodyScheduler(ctx, analyzed);
	}
	return boundedDelta ?? buildFullRebuildPlan(ctx, mv, analyzed, attachesBody);
}

/**
 * Route the analyzed body to the matching bounded-delta arm, or return `null` when its
 * shape fits **no** bounded-delta arm (the caller then builds the full-rebuild floor).
 * Each arm builder likewise returns `null` on a sub-shape mismatch and falls through
 * here. The arms keep only **determinism** as a hard reject (so their arm-specific
 * determinism diagnostic survives — see the individual builders); every other mismatch
 * is a `null` fall-through. Bag / no-output / size rejects live in the floor.
 */
export function tryBuildBoundedDeltaArm(ctx: MaterializedViewManagerContext, mv: MaintainedTableSchema, analyzed: BlockNode): MaintenancePlan | null {
	// A body that reads no source table has no bounded-delta arm → floor (which rejects
	// a sourceless body). (A self-join / TVF fan-out surfaces ≥2 refs or a TVF node.)
	const tableRefs = [...collectTableReferences(analyzed).values()].map(r => r.node);
	if (tableRefs.length === 0) return null;

	// Shapes no bounded-delta arm models — a window function reads across the partition,
	// set ops / recursive CTEs / DISTINCT / row caps are out of the bounded-delta model.
	// They are NOT rejected: a deterministic, keyed such body is maintained by the floor.
	if (containsNodeType(analyzed, PlanNodeType.Window)) return null;
	if (containsNodeType(analyzed, PlanNodeType.Distinct)) return null;
	if (containsNodeType(analyzed, PlanNodeType.SetOperation)) return null;
	if (containsNodeType(analyzed, PlanNodeType.RecursiveCTE)) return null;
	// Read off the plan, not the body AST: a LIMIT/OFFSET inside a view or FROM subquery
	// the body reads is not on the body's own AST.
	if (containsNodeType(analyzed, PlanNodeType.LimitOffset) || containsNodeType(analyzed, PlanNodeType.LimitChoice)) return null;

	const tableRef = tableRefs[0];
	const sourceSchema = tableRef.tableSchema;
	const sourceBase = `${sourceSchema.schemaName}.${sourceSchema.name}`.toLowerCase();

	// Single base source `T` joined to ONE lateral table-valued function — a fan-out
	// body (each base row produces N backing rows) → the prefix-delete arm. Routed
	// *before* the generic join branch below, because a lateral fan-out surfaces BOTH a
	// Join and a TableFunctionCall. A multi-base TVF body falls to the floor.
	if (containsNodeType(analyzed, PlanNodeType.TableFunctionCall)) {
		if (tableRefs.length !== 1) return null;
		return buildLateralTvfPrefixDeletePlan(ctx, mv, analyzed, tableRef, sourceBase);
	}

	// Any join → the shared-key join arm (two tables joined on a key unique on both), then
	// the join-residual arm (an inner join keyed by its driving table). Shared-key is tried
	// first: where both fit (an inner join whose foreign key is also both tables' primary key)
	// its other-side write is one key recompute instead of a reverse residual. A join that fans
	// out the driving table, an outer join not on a shared key, a >2-source join, or an
	// aggregate over a join returns `null` from both → floor. (The lateral-TVF fan-out above
	// is matched first because it also surfaces a join node.)
	if (containsAnyJoin(analyzed)) {
		return buildSharedKeyJoinPlan(ctx, mv, analyzed, tableRefs)
			?? buildJoinResidualPlan(ctx, mv, analyzed, tableRefs);
	}
	// A non-join multi-source body (e.g. a WHERE-subquery over a second table) has no
	// bounded-delta arm → floor.
	if (tableRefs.length > 1) return null;

	// Single-source aggregate (`group by` over bare columns) → residual-recompute arm.
	// Each changed source row belongs to exactly one group; maintenance recomputes that
	// group's backing row from live state. A scalar aggregate (no GROUP BY) is the one
	// group with an empty key: it takes the delta-aggregate fast path when its columns
	// retract arithmetically, else the floor.
	const aggregate = findAggregate(analyzed);
	if (aggregate) {
		return buildAggregateResidualPlan(ctx, mv, analyzed, tableRef, sourceBase, aggregate);
	}

	// The covering-index shape → inverse-projection arm (the default single-source arm).
	return buildInverseProjectionPlan(ctx, mv, analyzed, tableRef, sourceBase);
}

/**
 * Build an `'inverse-projection'` plan for the covering-index shape: a single
 * row-preserving source `T` with a primary key, a linear
 * `TableReference → optional Filter → Project → optional Sort` body, a projection that
 * resolves every source PK column (and every backing-key column) to a **passthrough**
 * source column — non-key columns may instead be a **deterministic scalar expression**
 * over the source row — and a partial WHERE evaluable on a single source row. Returns
 * `null` on any **shape** mismatch (the caller falls through to the full-rebuild floor);
 * a **non-deterministic** computed column is the one hard reject (its arm-specific
 * determinism diagnostic must survive rather than fall through to the floor's generic one).
 */
export function buildInverseProjectionPlan(
	ctx: MaterializedViewManagerContext,
	mv: MaintainedTableSchema,
	analyzed: BlockNode,
	tableRef: TableReferenceNode,
	sourceBase: string,
): MaintenancePlan | null {
	const db = ctx as unknown as Database;
	const sourceSchema = tableRef.tableSchema;

	const sourcePkCols = sourceSchema.primaryKeyDefinition.map(d => d.index);
	if (sourcePkCols.length === 0) return null; // source has no PK → floor

	const backing = requireBackingTable(ctx, mv);

	// Projection classification: each backing output column is either a passthrough
	// source column (a pure permutation entry) or a deterministic scalar expression
	// over the single source row. A passthrough makes maintenance a column copy; an
	// expression column evaluates `project(sourceRow)` via the runtime (still a pure
	// per-row function — O(log n), no body re-execution). PK / backing-key columns
	// must stay passthrough (the backing key and the inverse-projection conflict map
	// depend on it); non-key columns may be computed.
	//
	// "Passthrough" is value-preserving lineage (`resolveValuePreservingSourceCol`):
	// a bare column reference, OR one wrapped in `collate` / a no-op `cast` — those
	// wrappers copy the source VALUE verbatim, so the column-copy maintenance is
	// exact. This is what lets the collation-weakening migration shape (`select b
	// collate nocase as b from t`) register here with its coarsened backing key:
	// the per-row upsert is keyed under the backing PK's (output) collation, so a
	// colliding source row last-write-wins into the shared backing row, and a
	// delete of one colliding sibling removes the shared row (the documented
	// anomaly — docs/materialized-views.md § Coarsened backing keys).
	const sourceAttrToCol = new Map<number, number>();
	const sourceDescriptor: RowDescriptor = [];
	tableRef.getAttributes().forEach((a, i) => {
		sourceAttrToCol.set(a.id, i);
		sourceDescriptor[a.id] = i;
	});
	const producingByAttrId = collectProducingExprs(analyzed);
	const rootAttrs = relationalAttributes(analyzed);
	if (!rootAttrs) return null; // no relational output → floor (which hard-rejects it)

	const projectors: BackingProjector[] = [];
	for (let outCol = 0; outCol < rootAttrs!.length; outCol++) {
		const attr = rootAttrs![outCol];
		const sourceCol = attr ? resolveValuePreservingSourceCol(attr.id, sourceAttrToCol, producingByAttrId) : undefined;
		if (sourceCol !== undefined) {
			projectors.push({ kind: 'passthrough', sourceCol });
			continue;
		}
		// Computed column: a deterministic scalar over the source row. A
		// non-deterministic producer is a HARD reject (the arm-specific determinism
		// diagnostic must survive — so `random()` fails on *determinism*, not by silently
		// falling to a still-rejected floor); a deterministic-but-unsupported *shape*
		// (no resolvable producer, a subquery / cross-row reference, an async form)
		// returns `null` → the floor.
		const colName = attr?.name ?? `#${outCol}`;
		const producing = attr ? producingByAttrId.get(attr.id) : undefined;
		if (!producing) return null;
		const det = checkDeterministic(producing);
		if (!det.valid) {
			throw cannotMaterialize(mv.name,
				`it projects a non-deterministic expression column '${colName}' (${det.expression}); `
					+ `a row-time backing value must be reproducible from the source row`);
		}
		if (!isSingleRowEvaluable(producing, sourceDescriptor)) return null;
		let evalFn: (row: Row) => SqlValue;
		try {
			evalFn = compileSourceRowEvaluator(db, producing, sourceDescriptor);
		} catch {
			return null; // not row-time maintainable as a single-row scalar → floor
		}
		projectors.push({ kind: 'expr', eval: evalFn });
	}

	// Every source PK column must be projected as a passthrough column so the backing
	// key is a deterministic identity of the source row that `lookupCoveringConflicts`
	// can invert. A PK column produced only via an expression (or not at all) breaks
	// that recovery.
	const passthroughSourceCols = new Set(
		projectors.flatMap(p => p.kind === 'passthrough' ? [p.sourceCol] : []),
	);
	for (const pk of sourcePkCols) {
		if (!passthroughSourceCols.has(pk)) return null; // PK not passthrough-projected → floor
	}

	const backingPkDefinition = resolveBackingPkColumns(backing, ctx.getCollationResolver());

	// A computed column may never land in the backing primary key: the btree keys on
	// it and `lookupCoveringConflicts` recovers the source PK from it, both of which
	// require a passthrough source-column identity.
	for (const d of backingPkDefinition) {
		if (projectors[d.index]?.kind !== 'passthrough') return null; // computed backing-key col → floor
	}

	// Partial scope: every row filter on the body's plan spine (its own WHERE, and the
	// WHERE of any view / FROM subquery it reads — `collectBodyFilters`), evaluated by the
	// runtime on a single source row. A filter that is not a deterministic pure function of
	// the source row falls to the floor.
	const scope = compileFilterPredicate(db, collectBodyFilters(analyzed), sourceDescriptor);
	if (!scope) return null;
	const predicate = scope.predicate;

	// ── Cost gate (incremental-maintenance-cost-gate) ──
	// The covering-index shape's only structurally-sound maintenance strategy is
	// 'inverse-projection' (O(1) per changed row); 'full-rebuild' is the floor for bodies
	// this arm did NOT match (reached via the `null` fall-through above), so it is not a
	// competitor here. Eligibility is thus a cost choice among the sound strategies (argmin
	// maintenanceCost); for this shape it resolves to inverse-projection while recording the
	// choice + the cost inputs the runtime reuses.
	const soundStrategies: MaintenanceStrategy[] = ['inverse-projection'];
	const sourceStats = estimateMaintenanceStats(ctx, sourceSchema, projectors.length, predicate !== undefined);
	// Create-time change-cardinality estimate: ~1% of the source per statement (typical OLTP).
	const estimatedChangeCardinality = Math.max(1, sourceStats.tableRows * 0.01);
	const chosenStrategy = selectMaintenanceStrategy(soundStrategies, estimatedChangeCardinality, sourceStats);

	// Defensive: this arm's sound set is exactly ['inverse-projection']. A different choice
	// would mean the set grew without the corresponding apply-arm — fail loud rather than
	// register an unexecutable plan.
	if (chosenStrategy !== 'inverse-projection') {
		throw new QuereusError(
			`Internal error: cost gate selected unwired strategy '${chosenStrategy}' for materialized view '${mv.name}'`,
			StatusCode.INTERNAL,
		);
	}

	return {
		kind: 'inverse-projection',
		mv,
		sourceBase,
		backingSchema: mv.schemaName,
		backingTableName: mv.name,
		chosenStrategy,
		sourceStats,
		backingPkDefinition,
		projectors,
		predicate,
	};
}

/**
 * Build a `'residual-recompute'` plan for a single-source aggregate body
 * (`select g1,…, agg(…) from T [where P] group by g1,…` over **bare** group columns),
 * or return `null` on a shape mismatch (the caller falls through to the full-rebuild
 * floor). Each changed source row belongs to exactly one group `(g1,…)`; maintaining the
 * MV means recomputing that group's backing row from live state — delete the old slice,
 * run the group-keyed residual, upsert the recomputed slice (zero rows when the group
 * emptied). See {@link ResidualRecomputePlan} and `docs/incremental-maintenance.md`
 * § residual-recompute.
 *
 * A scalar aggregate (no GROUP BY) is handed to {@link buildScalarDeltaAggregatePlan}.
 *
 * A **non-deterministic** group/aggregate expression is the one hard reject (the
 * arm-specific determinism diagnostic must survive); every other mismatch — a computed
 * group key, a backing key that is not the group key — returns `null` → the floor.
 *
 * NOTE: the group binding is derived **directly** from the aggregate node's bare GROUP
 * BY columns, not via `extractBindings`. `analyzeRowSpecific`'s `'group'` classification
 * additionally requires the group key to cover a *source* unique key (so it reports
 * `'global'` for the common `group by <non-key>` body), which is the wrong test here —
 * the backing is keyed by the group key regardless of whether it is a source key.
 */
export function buildAggregateResidualPlan(
	ctx: MaterializedViewManagerContext,
	mv: MaintainedTableSchema,
	analyzed: BlockNode,
	tableRef: TableReferenceNode,
	sourceBase: string,
	aggregate: AggregateLike,
): MaintenancePlan | null {
	if (aggregate.groupBy.length === 0) {
		return buildScalarDeltaAggregatePlan(ctx, mv, analyzed, tableRef, sourceBase, aggregate);
	}

	// Map T's output attributes to source column indices. T is a bare
	// `TableReferenceNode`, so output-column index == source-column index.
	const sourceAttrToCol = new Map<number, number>();
	tableRef.getAttributes().forEach((a, i) => sourceAttrToCol.set(a.id, i));
	const producingByAttrId = collectProducingExprs(analyzed);

	// Transitive provenance: chase output-attr → producing ColumnReference chains
	// (Project-over-Aggregate adds a hop the single-hop `resolveSourceCol` cannot
	// follow) until landing on a T source column, or `undefined`.
	const resolveToSourceCol = (attrId: number): number | undefined =>
		resolveTransitiveSourceCol(attrId, sourceAttrToCol, producingByAttrId);

	// Each GROUP BY expression must be a bare source column (a computed group key has
	// no source-column index to bind / key the backing on) → otherwise the floor.
	const groupColumns: number[] = [];
	for (const expr of aggregate.groupBy) {
		if (!(expr instanceof ColumnReferenceNode)) return null;
		const sourceCol = sourceAttrToCol.get((expr as ColumnReferenceNode).attributeId);
		if (sourceCol === undefined) return null;
		groupColumns.push(sourceCol);
	}

	assertDeterministicAggregate(mv, aggregate);

	// Backing table + its physical PK. The aggregate's group-key FD
	// (`propagateAggregateFds`) makes the group key the backing key (via `keysOf`).
	const backing = requireBackingTable(ctx, mv);
	const backingPkDefinition = resolveBackingPkColumns(backing, ctx.getCollationResolver());

	// Map each backing-PK column back to the source group column it projects, so a
	// changed row's old backing-slice delete key can be built. Every backing-PK column
	// MUST resolve to a GROUP BY source column — else the backing key is not the group
	// key and point-keyed delete+upsert would be unsound → fall to the floor.
	const rootAttrs = relationalAttributes(analyzed);
	if (!rootAttrs) return null;
	const groupColumnSet = new Set(groupColumns);
	const backingPkSourceCols: number[] = [];
	for (const d of backingPkDefinition) {
		const attr = rootAttrs[d.index];
		const sourceCol = attr ? resolveToSourceCol(attr.id) : undefined;
		if (sourceCol === undefined || !groupColumnSet.has(sourceCol)) return null;
		backingPkSourceCols.push(sourceCol);
	}

	// Compile + cache the group-keyed residual once (the body with `g1 = :gk0 AND …`
	// injected on T). Re-run per affected group key against the live transaction.
	const relKey = relationKeyOf(tableRef);
	const residual = compileResidual(ctx, analyzed, relKey, groupColumns, 'gk');
	if (!residual) return null; // could not parameterize the residual → floor

	// Delta-aggregate fast path: build the descriptor when EVERY stored aggregate
	// column is delta-maintainable by its declared algebra (see the builder below).
	// `undefined` on any gate failure — the arm then stays a plain residual, unchanged.
	const delta = buildDeltaAggregateDescriptor(
		ctx as unknown as Database, mv, analyzed, tableRef, groupColumns, backingPkDefinition, backingPkSourceCols,
		rootAttrs, sourceAttrToCol, producingByAttrId, ctx.getCollationResolver(),
	);

	// ── Cost gate ──
	// The residual is the structurally-sound incremental arm for an aggregate body;
	// 'full-rebuild' is the always-correct floor for shapes where the residual is NOT
	// sound, so (as with inverse-projection) it is not a competitor here. When the delta
	// descriptor built, 'delta-aggregate' joins the sound set — an O(1)-per-change
	// arithmetic RMW, strictly cheaper than the per-group residual under the cost model,
	// so the argmin picks it. The descriptor is attached only when the gate chose it
	// (cost-strategy decoupling: `kind` stays 'residual-recompute' either way).
	const soundStrategies: MaintenanceStrategy[] = delta
		? ['delta-aggregate', 'residual-recompute']
		: ['residual-recompute'];
	const hasPredicate = collectBodyFilters(analyzed).length > 0;
	const sourceStats = estimateMaintenanceStats(ctx, tableRef.tableSchema, backing.columns.length, hasPredicate);
	sourceStats.residualExecutionCost = residual.cost;
	// A tighten-only (min/max) column re-derives a retracted group from the residual, so the
	// delta arm's cost is no longer pure arithmetic — feed the create-time expected-rescan
	// fraction into the `'delta-aggregate'` cost blend (maintenanceCost). A tighten body then
	// costs strictly more than a pure-group body but, for this insert-dominated estimate, still
	// below the always-residual arm, so the argmin keeps the delta arm.
	if (delta?.hasTighten) sourceStats.deltaTightenFallbackRatio = DELTA_TIGHTEN_FALLBACK_RATIO;
	const estimatedChangeCardinality = Math.max(1, sourceStats.tableRows * 0.01);
	const chosenStrategy = selectMaintenanceStrategy(soundStrategies, estimatedChangeCardinality, sourceStats);
	if (!soundStrategies.includes(chosenStrategy)) {
		throw new QuereusError(
			`Internal error: cost gate selected unwired strategy '${chosenStrategy}' for materialized view '${mv.name}'`,
			StatusCode.INTERNAL,
		);
	}

	return {
		kind: 'residual-recompute',
		mv,
		sourceBase,
		backingSchema: mv.schemaName,
		backingTableName: mv.name,
		chosenStrategy,
		sourceStats,
		binding: { kind: 'group', groupColumns: [...groupColumns] },
		residualScheduler: residual.schedulers,
		bindParamPrefix: 'gk',
		bindColumns: groupColumns,
		backingPkDefinition,
		backingPkSourceCols,
		delta: chosenStrategy === 'delta-aggregate' ? delta : undefined,
	};
}

/**
 * Determinism hard reject shared by both aggregate builders: a residual must reproduce
 * exactly what `select <body>` returns, so a volatile group/aggregate expression
 * (random()/now()/volatile UDF) fails with the arm-specific diagnostic rather than falling
 * to the floor's generic one.
 */
function assertDeterministicAggregate(mv: MaintainedTableSchema, aggregate: AggregateLike): void {
	for (const expr of aggregate.groupBy) {
		const det = checkDeterministic(expr);
		if (!det.valid) throw cannotMaterialize(mv.name, `it groups by a non-deterministic expression (${det.expression})`);
	}
	for (const agg of aggregate.aggregates) {
		const det = checkDeterministic(agg.expression);
		if (!det.valid) throw cannotMaterialize(mv.name, `it aggregates a non-deterministic expression (${det.expression})`);
	}
}

/**
 * Build the `'residual-recompute'` plan for a **scalar** aggregate (no GROUP BY) on the
 * delta-aggregate fast path, or return `null` → the floor. A scalar aggregate is the one
 * group whose key is empty: the backing's primary key is empty, every source change folds
 * into that group, and its row always exists (over an empty source the body still yields
 * `count` 0 / `sum` NULL — see {@link DeltaAggregateDescriptor.scalar}).
 *
 * Only a descriptor that is retraction-safe and has no tighten column qualifies. A min/max
 * or nullable-argument-sum body would re-derive the group from the residual on a
 * retraction, and for an empty key the residual is the whole body: a whole-source read per
 * write that would also slip past the floor's row-threshold reject, which exists to stop
 * exactly that. So the residual is deliberately left out of the sound set; it is carried
 * only for the poisoned-accumulation (OR FAIL revert) and cold inline paths.
 */
function buildScalarDeltaAggregatePlan(
	ctx: MaterializedViewManagerContext,
	mv: MaintainedTableSchema,
	analyzed: BlockNode,
	tableRef: TableReferenceNode,
	sourceBase: string,
	aggregate: AggregateLike,
): MaintenancePlan | null {
	assertDeterministicAggregate(mv, aggregate);

	const backing = requireBackingTable(ctx, mv);
	const backingPkDefinition = resolveBackingPkColumns(backing, ctx.getCollationResolver());
	// A user-declared key on the maintained table (`alter table … set maintained`) makes the
	// one row move between keys as its values change — the floor maintains that.
	if (backingPkDefinition.length > 0) return null;

	const rootAttrs = relationalAttributes(analyzed);
	if (!rootAttrs) return null;
	const sourceAttrToCol = new Map<number, number>();
	tableRef.getAttributes().forEach((a, i) => sourceAttrToCol.set(a.id, i));
	const producingByAttrId = collectProducingExprs(analyzed);

	const delta = buildDeltaAggregateDescriptor(
		ctx as unknown as Database, mv, analyzed, tableRef, [], backingPkDefinition, [],
		rootAttrs, sourceAttrToCol, producingByAttrId, ctx.getCollationResolver(),
	);
	if (!delta || !delta.retractionSafe || delta.hasTighten) return null;

	// For an empty key the key-filtered residual IS the whole body (and `compileResidual`
	// cannot inject an empty key filter), so one compilation serves as both the residual
	// and the degrade-to-rebuild scheduler.
	// NOTE: the cold inline path (a change with no statement batch, e.g. REPLACE eviction)
	// runs this whole-body residual once per change, unchecked by the row threshold; if that
	// shows up slow over a large source, apply cold changes through the delta arithmetic.
	const body = compileOverSources(ctx, analyzed);
	const hasPredicate = collectBodyFilters(analyzed).length > 0;
	const sourceStats = estimateMaintenanceStats(ctx, tableRef.tableSchema, backing.columns.length, hasPredicate);
	sourceStats.residualExecutionCost = body.cost;

	return {
		kind: 'residual-recompute',
		mv,
		sourceBase,
		backingSchema: mv.schemaName,
		backingTableName: mv.name,
		// The sole sound strategy, so there is nothing for the cost gate to choose between.
		chosenStrategy: 'delta-aggregate',
		sourceStats,
		binding: { kind: 'global' },
		residualScheduler: { seek: body.scheduler },
		fullRebuildScheduler: body.scheduler,
		bindParamPrefix: 'gk',
		bindColumns: [],
		backingPkDefinition,
		backingPkSourceCols: [],
		delta,
	};
}

/**
 * Build the {@link DeltaAggregateDescriptor} for a single-source aggregate body, or
 * return `undefined` when any column fails the delta eligibility gate (the arm then
 * stays a plain residual — a gate failure is never an error). Function-generic by
 * construction: every judgment reads the aggregate call node's registry-resolved
 * schema and its DECLARED {@link AggregateAlgebra} — never an aggregate-name list.
 *
 * The gate, per stored backing column:
 *  - a **group-key passthrough** column must resolve (transitively) to a GROUP BY
 *    source column that also backs a backing-PK position (so its flush value is the
 *    group key itself);
 *  - a directly **delta-maintainable aggregate** column must be a plain call (`agg(x)` /
 *    `agg()` — no DISTINCT, FILTER, ORDER BY, multi-arg) whose declared algebra has
 *    `merge` + `negate` + `decode`, with a **bare source column** argument (the delta
 *    steps the raw value);
 *  - **exact value domain**: the aggregate's declared return type is INTEGER-physical
 *    (count-shaped — exact regardless of argument), OR its argument column's static
 *    type is INTEGER-physical (integer sum). A REAL/NUMERIC/TEXT sum drifts under
 *    repeated add/subtract and would diverge byte-exactly from the live re-evaluation
 *    the oracle compares against — such a column disqualifies the whole MV (residual);
 *  - a **tighten-only** column (min/max, and any UDAF whose merge is a join-semilattice
 *    like `bit_or`/`bool_or`) — a plain call declaring `merge` + `decode` but NO `negate`
 *    — is admitted with `deltaClass: 'tighten'`. It needs no exact-value-domain gate
 *    (merge is idempotent selection, not accumulating arithmetic → no drift) and is never
 *    retraction-safe: an insert `merge`s the new value in cheaply, but a retracted group
 *    re-derives wholesale from the residual (via the descriptor's `hasTighten`) rather
 *    than trusting the arithmetic;
 *  - a **decomposition-maintained** column (the avg class) — a plain call whose algebra
 *    declares `decompose` (a scalar formula over sibling partials, e.g. avg ≡ sum/count)
 *    but is not itself directly maintainable — is admitted only when EVERY partial it
 *    names ({@link resolveDecomposePartial}) is also stored as a sibling column of this
 *    same body and is itself delta-maintainable. It carries no independent accumulation;
 *    at flush its value is `combine([finalized(partial) …])`. If any partial is missing
 *    or not delta-maintainable the whole MV falls to residual (avg is the first client of
 *    this class, not a special case);
 *  - any other column shape (a constant, an expression over the group key, …) fails.
 *
 * Whole-body requirements:
 *  - **no post-aggregate filter** (HAVING, or an outer WHERE over the aggregate
 *    output): such a filter breaks the arithmetic invariant "stored row == the
 *    group's full accumulator" — a filtered-out group has contributions but no
 *    stored row, so a later delta would rebuild it from the identity and understate
 *    the aggregate. The residual re-evaluates the filter per group and stays exact;
 *  - a **count(*) multiplicity witness** — a zero-arg delta-maintainable column with
 *    `decodeExact` (its stored value must reconstruct exactly, since it decides group
 *    emptiness under retraction). Without it, emptiness cannot be told from an
 *    all-NULL sum;
 *  - **BINARY collations** on every backing-PK (group key) column: the flush's stored-
 *    row read is the host's `scanEffective` equality-prefix seek, whose prefix compare
 *    is binary (scan-layer.ts). Unlike the prefix-delete arm there is no source-PK
 *    uniqueness collapsing collation classes to one byte form here, so a non-BINARY
 *    group key could miss a collation-equal / byte-different stored row — residual
 *    instead;
 *  - the body's row filters (if any — its own WHERE and any inlined view / FROM-subquery
 *    WHERE, `collectBodyFilters`) must compile to a single-source-row predicate
 *    (`compileFilterPredicate`) so per-row contributions can be scoped exactly.
 *
 * Per-column `retractionSafe` (see {@link DeltaAggregateColumn}) is recorded rather
 * than gated: a not-retraction-safe descriptor still serves the bulk-insert fast path,
 * and the flush re-derives only the retracted groups through the residual.
 */
export function buildDeltaAggregateDescriptor(
	db: Database,
	mv: MaintainedTableSchema,
	analyzed: BlockNode,
	tableRef: TableReferenceNode,
	groupColumns: readonly number[],
	backingPkDefinition: ReadonlyArray<BackingPkColumn>,
	backingPkSourceCols: readonly number[],
	rootAttrs: ReadonlyArray<{ id: number } | undefined>,
	sourceAttrToCol: Map<number, number>,
	producingByAttrId: Map<number, ScalarPlanNode>,
	collationResolver: CollationResolver,
): DeltaAggregateDescriptor | undefined {
	const sourceSchema = tableRef.tableSchema;
	const groupColumnSet = new Set(groupColumns);

	// Post-aggregate filter gate: a Filter whose subtree contains the aggregate is a
	// HAVING (or an outer WHERE over the aggregate output). It breaks the arithmetic
	// invariant "stored row == the group's full accumulator" — a filtered-out group has
	// contributions but no stored row, so a later delta would rebuild it from the
	// identity and understate the aggregate. (The body WHERE sits BELOW the aggregate —
	// its Filter subtree contains no aggregate node — and stays delta-eligible via the
	// compiled scope predicate below.)
	if (hasFilterAboveAggregate(analyzed)) return undefined;

	// Binary-collation gate on the backing PK (the flush's binary equality-prefix read).
	for (const d of backingPkDefinition) {
		if (!isBinaryCollation(d.collation)) return undefined;
	}

	// Body row filters → single-row scope predicate (contributions outside it are dropped,
	// mirroring the residual, which runs the same plan). With no filter above the aggregate
	// (gated just above), every spine filter sits below it. An uncompilable filter → residual.
	const sourceDescriptor: RowDescriptor = [];
	for (const [attrId, col] of sourceAttrToCol) sourceDescriptor[attrId] = col;
	const scope = compileFilterPredicate(db, collectBodyFilters(analyzed), sourceDescriptor);
	if (!scope) return undefined;
	const predicate: CompiledPredicate | undefined = scope.predicate;

	// Chase an output attr's producing chain to its terminal (non-ColumnReference)
	// expression — the aggregate call node for an aggregate output column.
	const resolveTerminalProducing = (attrId: number): ScalarPlanNode | undefined => {
		const seen = new Set<number>();
		let cur = attrId;
		while (!seen.has(cur)) {
			seen.add(cur);
			const expr = producingByAttrId.get(cur);
			if (expr instanceof ColumnReferenceNode) { cur = expr.attributeId; continue; }
			return expr;
		}
		return undefined;
	};

	const aggColumns: DeltaAggregateColumn[] = [];
	const groupOut: Array<{ readonly backingCol: number; readonly pkPos: number }> = [];
	// Decomposition-maintained columns (the avg class), collected raw here and bound to
	// their sibling stored partials in a second pass below — the partials may project
	// before OR after the decompose column, so they cannot be resolved inline.
	const pendingDecompose: Array<{ readonly backingCol: number; readonly argSourceCol: number | undefined; readonly decomposition: AggregateDecomposition }> = [];
	for (let outCol = 0; outCol < rootAttrs.length; outCol++) {
		const attr = rootAttrs[outCol];
		if (!attr) return undefined;
		const sourceCol = resolveTransitiveSourceCol(attr.id, sourceAttrToCol, producingByAttrId);
		if (sourceCol !== undefined) {
			// Group-key passthrough: its flush value is the group key at the matching
			// backing-PK position (covers duplicate projections of a group column).
			if (!groupColumnSet.has(sourceCol)) return undefined;
			const pkPos = backingPkSourceCols.indexOf(sourceCol);
			if (pkPos < 0) return undefined;
			groupOut.push({ backingCol: outCol, pkPos });
			continue;
		}
		const producing = resolveTerminalProducing(attr.id);
		if (!(producing instanceof AggregateFunctionCallNode)) return undefined;
		// Plain call only: DISTINCT folds duplicates (delta cannot), FILTER/ORDER BY
		// change the contribution set, multi-arg has no single raw value to step.
		if (producing.isDistinct || producing.filter || (producing.orderBy && producing.orderBy.length > 0)) return undefined;
		if (producing.args.length > 1) return undefined;
		const unboundSchema = producing.functionSchema;
		if (!isAggregateFunctionSchema(unboundSchema)) return undefined;
		// A bare source column argument (both classes below step / decompose over the raw
		// value); a zero-arg (count(*)-shaped) call carries none.
		//
		// Bind the schema to the argument's comparison context ONCE here at plan build:
		// the BOUND schema/algebra are what the delta arm executes (step at statement
		// accumulation, merge/decode/finalize at flush — database-materialized-views-
		// apply.ts), so store maintenance ranks by the same comparator as direct
		// evaluation (min/max over TIMESPAN/JSON/collated text).
		// NOTE (soundness assumption): the flush's decode reconstructs an accumulator from the STORED
		// backing value and merges it against step contributions from SOURCE rows. For
		// min/max the backing column's type is inferReturnType(argType) = argType, so one
		// binding covers both sides. An aggregate whose result type differed from its
		// argument type would need two bindings — none exists today that is both
		// delta-maintainable and comparison-sensitive; state the assumption rather than
		// generalizing for it.
		let argSourceCol: number | undefined;
		const argBindings: AggregateArgBinding[] = [];
		if (producing.args.length === 1) {
			const arg = producing.args[0];
			if (!(arg instanceof ColumnReferenceNode)) return undefined; // bare column args only
			argSourceCol = resolveTransitiveSourceCol(arg.attributeId, sourceAttrToCol, producingByAttrId);
			if (argSourceCol === undefined) return undefined;
			const argType = arg.getType();
			argBindings.push({
				logicalType: argType.logicalType as LogicalType,
				collation: argType.collationName ? collationResolver(argType.collationName) : undefined,
			});
		}
		const schema = bindAggregateSchema(unboundSchema, argBindings);
		const algebra = schema.algebra;
		// Class routing — declaration-driven, never an aggregate-name list:
		//  - **directly delta-maintainable** (`merge` + `negate` (retraction) + `decode` —
		//    the backing stores finalized values, not accumulators): accumulate it as an
		//    ordinary partial;
		//  - else a **decomposition-maintained** column whose value is a formula over
		//    sibling partials (`algebra.decompose`, e.g. avg ≡ sum/count) — deferred to the
		//    pass below that binds each partial to a stored sibling; it accumulates nothing;
		//  - anything else disqualifies the whole MV → residual.
		if (algebra?.negate && algebra.decode) {
			// Exact numeric domain: an INTEGER-physical declared result (count-shaped — the
			// accumulator never holds a float) or an INTEGER-physical argument column
			// (integer sum). Anything else may drift under repeated add/subtract.
			// NOTE: if a REAL-domain sum ever needs the fast path, it needs compensated
			// (Kahan) accumulation or a periodic-rescan discipline — a design change, not a
			// relaxation of this gate.
			const resultExact = schema.returnType.logicalType.physicalType === PhysicalType.INTEGER;
			const argExact = argSourceCol !== undefined
				&& sourceSchema.columns[argSourceCol]?.logicalType.physicalType === PhysicalType.INTEGER;
			if (!resultExact && !argExact) return undefined;
			const retractionSafe = algebra.decodeExact === true
				|| (argSourceCol !== undefined && columnNeverNullOnRead(sourceSchema, argSourceCol));
			aggColumns.push({
				backingCol: outCol,
				schema,
				algebra,
				deltaClass: 'group',
				argSourceCol,
				isMultiplicity: producing.args.length === 0,
				retractionSafe,
			});
			continue;
		}
		// Tighten-only (join-semilattice): `merge` + `decode` but NO `negate` — min/max, and
		// any UDAF whose merge is idempotent selection (bit_or/bool_or). An insert `merge`s the
		// new value in cheaply (min/max tighten toward the new extreme); a retraction cannot be
		// undone arithmetically, so a retracted group falls back to the residual
		// (retractionSafe:false, and the descriptor's hasTighten routes the whole group there
		// whether or not a row is stored). NO exact-numeric-domain gate: merge is idempotent
		// selection, not accumulating arithmetic, so there is no float drift to guard — a tighten
		// column over any comparable domain (REAL/TEXT included) stays byte-exact vs the live
		// re-evaluation. A negate+decode column that failed the exact-domain gate above already
		// returned undefined, so only a decode-without-negate aggregate reaches here.
		if (algebra?.decode && !algebra.negate) {
			aggColumns.push({
				backingCol: outCol,
				schema,
				algebra,
				deltaClass: 'tighten',
				argSourceCol,
				isMultiplicity: producing.args.length === 0,
				retractionSafe: false,
			});
			continue;
		}
		if (algebra?.decompose) {
			pendingDecompose.push({ backingCol: outCol, argSourceCol, decomposition: algebra.decompose });
			continue;
		}
		return undefined; // neither directly maintainable, tighten-only, nor decomposable → residual
	}

	// Multiplicity witness: a zero-arg delta-maintainable column whose decode is exact
	// (its merged value decides group emptiness, so the reconstruction must survive
	// retraction). Structural — not name-based. A decompose column is never the witness
	// (it accumulates nothing — the requirement is a real stored count(*)).
	const multiplicityIndex = aggColumns.findIndex(c => c.isMultiplicity && c.algebra.decodeExact === true);
	if (multiplicityIndex < 0) return undefined;
	if (aggColumns.length === 0) return undefined; // defensive — findAggregate implies ≥1

	// Bind each decomposition column's partials to sibling STORED, delta-maintained columns
	// (every `aggColumns` entry already passed the accumulator gate, so it is itself delta-
	// maintainable). A partial that maps to no such sibling disqualifies the whole MV →
	// residual (honest and visible: the user wrote a body without the partials the formula
	// names). The decompose column's `combine` recomputes exactly per group at flush.
	const decomposeColumns: DeltaDecomposeColumn[] = [];
	for (const pd of pendingDecompose) {
		const partialIndices: number[] = [];
		for (const p of pd.decomposition.partials) {
			const idx = resolveDecomposePartial(p, pd.argSourceCol, aggColumns, sourceSchema);
			if (idx === undefined) return undefined;
			partialIndices.push(idx);
		}
		decomposeColumns.push({ backingCol: pd.backingCol, partialIndices, combine: pd.decomposition.combine });
	}

	return {
		aggColumns,
		decomposeColumns,
		groupColumns: groupOut,
		multiplicityIndex,
		backingColumnCount: rootAttrs.length,
		retractionSafe: aggColumns.every(c => c.retractionSafe),
		hasTighten: aggColumns.some(c => c.deltaClass === 'tighten'),
		scalar: groupColumns.length === 0,
		predicate,
	};
}

/**
 * Resolve one {@link AggregateDecomposition} partial (e.g. avg's `sum` / `count`) to the
 * index of a sibling stored, delta-maintainable aggregate column — an `aggColumns` entry
 * matching the partial's function name and argument. Returns `undefined` when no such
 * sibling is stored (the decompose column is then not maintainable → the MV falls to the
 * residual). The write-side twin of `query-rewrite-matcher.resolveMergeablePartial`.
 *
 * `'same-arg'` targets a sibling over the decompose column's own argument (`f(thisArg)`);
 * `'star'` targets a zero-arg (`count(*)`-shaped) sibling. The **count(*) fallback** mirrors
 * the read-side relaxation from `feat-mv-agg-rollup-retarget`: a stored `count(*)` substitutes
 * for a `count(x)` divisor only when `x` is declared **NOT NULL** — then `count(*)` excludes
 * the same (zero) NULLs `count(x)` would, so the recombine stays exact.
 */
function resolveDecomposePartial(
	p: { readonly func: string; readonly arg: 'same-arg' | 'star' },
	ownerArgSourceCol: number | undefined,
	aggColumns: readonly DeltaAggregateColumn[],
	sourceSchema: TableSchema,
): number | undefined {
	// NOTE: a partial resolves only to an `aggColumns` entry, which already passed the
	// accumulator gate — a BARE source column argument plus the INTEGER-exact-domain check.
	// That is what keeps the decomposed value byte-exact: a partial like `sum(log x)` (a
	// non-bare, float-producing argument) can never be a stored delta-maintainable sibling,
	// so a true geometric mean is NOT delta-decomposable and correctly falls to the residual.
	const targetArg = p.arg === 'star' ? undefined : ownerArgSourceCol;
	const funcName = p.func.toLowerCase();
	const find = (name: string, argCol: number | undefined): number =>
		aggColumns.findIndex(c => c.schema.name.toLowerCase() === name && c.argSourceCol === argCol);
	let idx = find(funcName, targetArg);
	if (idx < 0 && funcName === 'count' && targetArg !== undefined
		&& columnNeverNullOnRead(sourceSchema, targetArg)) {
		idx = find('count', undefined); // count(*) qualifies as the count(x) divisor when x is NOT NULL
	}
	return idx < 0 ? undefined : idx;
}

/**
 * True when any Filter node's subtree contains an aggregate node — i.e. the plan
 * filters the AGGREGATE OUTPUT (HAVING, or an outer WHERE over a grouped subquery).
 * The body WHERE is the complement case: its Filter sits below the aggregate, so its
 * subtree contains none. Used by {@link buildDeltaAggregateDescriptor}'s gate.
 */
function hasFilterAboveAggregate(node: PlanNode): boolean {
	if (node.nodeType === PlanNodeType.Filter && findAggregate(node) !== undefined) return true;
	for (const child of node.getChildren()) {
		if (hasFilterAboveAggregate(child as unknown as PlanNode)) return true;
	}
	return false;
}

// NOTE: this module is ~1950 lines (wc -l, 2026-12-07); the join arms below, from
// buildJoinResidualPlan through mapBackingKeyToPairs (~560 lines), are the unit to move into
// their own module if it grows further.

/**
 * Build a `'join-residual'` plan for an **inner/cross join keyed by its driving table**
 * (`select … from T join P on T.a = P.b`, the backing keyed on `T`'s primary key), or return
 * `null` on a shape mismatch (the caller falls through to the full-rebuild floor). The driving
 * table `T` is the one whose primary key the optimizer surfaced as the backing key; the other
 * base ref is the lookup `P`. See {@link JoinResidualPlan} and `docs/mv-maintenance.md`
 * § join-residual.
 *
 * Shared gates (a mismatch on any returns `null` → floor): exactly two distinct base tables; no
 * aggregate over the join; the backing primary key is exactly `T`'s, projected as passthrough
 * columns (each changed `T` row maps to one backing row, and every residual row carries its
 * backing key); a deterministic `ON` and WHERE; and a lookup mode ({@link selectLookupMode}). A
 * **non-deterministic** projection is the one hard reject (its arm-specific determinism
 * diagnostic must survive).
 */
export function buildJoinResidualPlan(
	ctx: MaterializedViewManagerContext,
	mv: MaintainedTableSchema,
	analyzed: BlockNode,
	tableRefs: TableReferenceNode[],
): MaintenancePlan | null {
	// A >2-source join or an aggregate over the join has no join-residual binding → floor.
	if (tableRefs.length !== 2) return null;
	if (findAggregate(analyzed)) return null;

	const backing = requireBackingTable(ctx, mv);
	const backingPkDefinition = resolveBackingPkColumns(backing, ctx.getCollationResolver());

	const rootAttrs = relationalAttributes(analyzed);
	if (!rootAttrs) return null;
	const producingByAttrId = collectProducingExprs(analyzed);
	const refInfos = joinRefInfos(tableRefs);

	const driving = resolveDrivingTable(backingPkDefinition, rootAttrs, refInfos, producingByAttrId);
	if (!driving) return null;
	const { backingPkSourceCols } = driving;
	const t = refInfos[driving.tIndex];
	const p = refInfos[driving.tIndex === 0 ? 1 : 0];
	const tSchema = t.ref.tableSchema;
	const sourceBase = relationBaseName(tSchema);
	const lookupBase = relationBaseName(p.ref.tableSchema);
	if (sourceBase === lookupBase) return null; // self-join → floor

	// The backing key must be EXACTLY the driving source's PK (each `T` row → one backing
	// row). Verify it resolved to a real PK key (not the all-columns fallback) by
	// set-equality with `T`'s declared PK.
	const tPkCols = tSchema.primaryKeyDefinition.map(d => d.index);
	if (tPkCols.length === 0) return null;
	const backingPkSet = new Set(backingPkSourceCols);
	if (backingPkSet.size !== tPkCols.length || !tPkCols.every(c => backingPkSet.has(c))) return null;

	// A volatile `ON` would make every residual irreproducible → the floor's pragma-gated reject.
	const join = findLogicalJoin(analyzed);
	if (join?.condition && !checkDeterministic(join.condition).valid) return null;
	// Any row filter on the plan spine counts — a view the body reads carries its WHERE in
	// the plan, not on the body's AST.
	const hasWhere = collectBodyFilters(analyzed).length > 0;
	const lookup = selectLookupMode(analyzed, join, t, p, refInfos, producingByAttrId, hasWhere);
	if (!lookup) return null;

	assertDeterministicJoinProjection(mv, rootAttrs, producingByAttrId);
	// A volatile WHERE would make every residual (which embeds it) irreproducible → fall to
	// the floor's pragma-gated whole-body determinism reject, not an unsound bounded-delta arm.
	if (hasWhere && bodyWhereIsNonDeterministic(analyzed)) return null;

	// Forward (`T`) residual: the body with `T.pk = :pk0 AND …` injected on `T`. Recomputes
	// the one joined row for a changed `T` row (delegated to `applyForwardResidual`). It is
	// the per-key unit the degrade crossover trades against a rebuild, so its compiled cost
	// is the one stamped into sourceStats below.
	const forwardResidual = compileResidual(ctx, analyzed, relationKeyOf(t.ref), tPkCols, 'pk');
	if (!forwardResidual) return null;

	// Reverse (`P`) residual: the body — WHERE retained — with the lookup key filter injected
	// on `P`; per changed `P` key it returns every currently in-scope joined row. Candidate mode
	// skips NULL lookup keys (the join's `=` never matches NULL), so it needs no null-key form.
	const pRelKey = relationKeyOf(p.ref);
	const reverseResidual = lookup.kind === 'candidate'
		? compileSeekResidual(ctx, analyzed, pRelKey, lookup.pCols, 'pk')
		: compileResidual(ctx, analyzed, pRelKey, lookup.pCols, 'pk');
	if (!reverseResidual) return null;
	const candidateResidual = lookup.kind === 'candidate'
		? compileLookupCandidateResidual(ctx, tSchema, backingPkSourceCols, lookup.tCols)
		: undefined;
	if (candidateResidual === null) return null;

	// ── Cost gate (parity with the other residual arms) ──
	const soundStrategies: MaintenanceStrategy[] = ['residual-recompute'];
	const sourceStats = estimateMaintenanceStats(ctx, tSchema, backing.columns.length, hasWhere);
	sourceStats.residualExecutionCost = forwardResidual.cost;
	const estimatedChangeCardinality = Math.max(1, sourceStats.tableRows * 0.01);
	const chosenStrategy = selectMaintenanceStrategy(soundStrategies, estimatedChangeCardinality, sourceStats);
	if (chosenStrategy !== 'residual-recompute') {
		throw new QuereusError(
			`Internal error: cost gate selected unwired strategy '${chosenStrategy}' for materialized view '${mv.name}'`,
			StatusCode.INTERNAL,
		);
	}

	return {
		kind: 'join-residual',
		mv,
		sourceBase,
		backingSchema: mv.schemaName,
		backingTableName: mv.name,
		chosenStrategy,
		sourceStats,
		binding: { kind: 'row', keyColumns: [...tPkCols] },
		residualScheduler: forwardResidual.schedulers,
		bindParamPrefix: 'pk',
		bindColumns: tPkCols,
		backingPkDefinition,
		backingPkSourceCols,
		lookupBase,
		lookupResidualScheduler: reverseResidual.schedulers,
		lookupCandidateScheduler: candidateResidual?.schedulers,
		lookupBindColumns: [...lookup.pCols],
		lookupBindParamPrefix: 'pk',
	};
}

/** Each base table reference of a join body with its attribute → source-column map. */
function joinRefInfos(tableRefs: readonly TableReferenceNode[]): JoinRefInfo[] {
	return tableRefs.map(ref => {
		const attrToCol = new Map<number, number>();
		ref.getAttributes().forEach((a, i) => attrToCol.set(a.id, i));
		return { ref, attrToCol };
	});
}

/**
 * Identify the driving table `T` of a join body as the one reference every backing-PK column
 * resolves to, and map each backing-PK column to its `T` source column (the delete key the
 * forward arm builds), in backing-PK order. `null` when a backing-PK column resolves to
 * neither reference, or the columns span both — the backing is not keyed on one source's
 * columns (`keysOf` found no such key, or fell back to all columns).
 */
function resolveDrivingTable(
	backingPkDefinition: ReadonlyArray<BackingPkColumn>,
	rootAttrs: readonly Attribute[],
	refInfos: readonly JoinRefInfo[],
	producingByAttrId: Map<number, ScalarPlanNode>,
): { tIndex: number; backingPkSourceCols: number[] } | null {
	let tIndex: number | undefined;
	const backingPkSourceCols: number[] = [];
	for (const d of backingPkDefinition) {
		const attr = rootAttrs[d.index];
		let resolvedRef: number | undefined;
		let resolvedCol: number | undefined;
		for (let i = 0; i < refInfos.length; i++) {
			const sc = attr ? resolveTransitiveSourceCol(attr.id, refInfos[i].attrToCol, producingByAttrId) : undefined;
			if (sc !== undefined) { resolvedRef = i; resolvedCol = sc; break; }
		}
		if (resolvedRef === undefined || resolvedCol === undefined) return null;
		if (tIndex === undefined) tIndex = resolvedRef;
		else if (tIndex !== resolvedRef) return null;
		backingPkSourceCols.push(resolvedCol);
	}
	return tIndex === undefined ? null : { tIndex, backingPkSourceCols };
}

/**
 * How a `'join-residual'` plan maintains writes to its lookup table `P`, with the `P` columns
 * a changed `P` row's key is read from (bound to `pk0…` in the reverse residual):
 *  - `'upsert-only'` keys on `P`'s primary key; the reverse residual's rows are upserted.
 *  - `'candidate'` keys on `P`'s join columns; `tCols` are the `T` columns paired with them, in
 *    the same order, which the candidate residual binds to the same key tuple.
 */
type JoinLookupMode =
	| { readonly kind: 'upsert-only'; readonly pCols: readonly number[] }
	| { readonly kind: 'candidate'; readonly pCols: readonly number[]; readonly tCols: readonly number[] };

/**
 * Choose the lookup mode, or `null` when neither is sound (→ floor):
 *  - **upsert-only** when a write to `P` cannot change which `T` rows have an output row
 *    ({@link lookupWritesKeepMembership});
 *  - otherwise **candidate diff** when the join admits it ({@link candidateLookupMode}).
 */
function selectLookupMode(
	analyzed: BlockNode,
	join: JoinNode | undefined,
	t: JoinRefInfo,
	p: JoinRefInfo,
	refInfos: readonly JoinRefInfo[],
	producingByAttrId: Map<number, ScalarPlanNode>,
	hasWhere: boolean,
): JoinLookupMode | null {
	if (lookupWritesKeepMembership(analyzed, t, producingByAttrId, hasWhere)) {
		const pPkCols = p.ref.tableSchema.primaryKeyDefinition.map(d => d.index);
		if (pPkCols.length > 0) return { kind: 'upsert-only', pCols: pPkCols };
	}
	return join ? candidateLookupMode(join, t, p, refInfos, producingByAttrId) : null;
}

/**
 * True when a write to `P` can only re-derive existing output rows, never add or remove one:
 * the join is inner/cross and provably 1:1 on `T` ({@link proveOneToOneJoin} — a NOT-NULL
 * foreign key from `T` to `P`'s primary key under enforced referential integrity, and no
 * fan-out), and the WHERE does not reference `P`. Then the `T` rows joined to a `P` row are
 * `{ t : t.fk = P.pk }`, fixed by a `T` column, and the WHERE cannot flip on a `P` write.
 */
function lookupWritesKeepMembership(
	analyzed: BlockNode,
	t: JoinRefInfo,
	producingByAttrId: Map<number, ScalarPlanNode>,
	hasWhere: boolean,
): boolean {
	const root = rootRelationalNode(analyzed);
	if (!root) return false;
	const proof = proveOneToOneJoin(root, t.ref.tableSchema);
	if (!proof.ok) return false;
	// An outer join keeps null-extended rows the reverse residual (which filters `P`) drops.
	const topJoin = proof.topJoin;
	const joinType = topJoin && CapabilityDetectors.isJoin(topJoin) ? topJoin.getJoinType() : undefined;
	if (joinType !== 'inner' && joinType !== 'cross') return false;
	return !hasWhere || !bodyWhereReferencesLookup(analyzed, t.attrToCol, producingByAttrId);
}

/**
 * The candidate-diff lookup mode, or `null` when the join does not admit it: an **inner** join
 * whose usable key equalities ({@link collectKeyEquiPairs}) put a
 * unique key of `P` on the `P` side (all usable pairs; a superset of a key is fine; nothing is
 * required of `T`'s side), each pair's two columns declaring the same collation.
 *
 * Then a `T` row `t` can join only the one `P` row whose pair columns equal `t`'s, and every
 * other `ON` conjunct and WHERE term reads only `t` and that row — so `t`'s output row is a
 * function of `t` and `P[t.a]` alone, and the `T` rows a changed `P` key `k` can affect are
 * exactly those with `t.a = k`, found by reading `T` at `k` whether or not `P[k]` still exists.
 * The candidate read, the reverse residual's key filter, and the join must compare under
 * collations that agree: the key filters compare under each column's declared collation, hence
 * the equal-collation gate (the join's comparison collation refines it — `pairKeepsKeysUnique`).
 *
 * NOTE: a foreign-key join whose WHERE references `P` used to keep a delete-capable lookup
 * through a membership residual reaching `T` via the join; it now takes this mode, so if its
 * pair columns differ in collation it falls to the floor instead. Accepted: one delete-capable
 * mechanism instead of two; revisit if such a body shows up slow.
 */
function candidateLookupMode(
	join: JoinNode,
	t: JoinRefInfo,
	p: JoinRefInfo,
	refInfos: readonly JoinRefInfo[],
	producingByAttrId: Map<number, ScalarPlanNode>,
): JoinLookupMode | null {
	if (join.joinType !== 'inner') return null;
	const inputs = collectKeyEquiPairs(join, refInfos, producingByAttrId);
	if (!inputs) return null;
	const tIsLeft = inputs.left === t;
	const tCols = inputs.pairs.map(pair => tIsLeft ? pair.leftCol : pair.rightCol);
	const pCols = inputs.pairs.map(pair => tIsLeft ? pair.rightCol : pair.leftCol);
	const tColumns = t.ref.tableSchema.columns;
	const pColumns = p.ref.tableSchema.columns;
	const collationsAgree = tCols.every((tc, i) =>
		normalizeCollation(tColumns[tc]?.collation) === normalizeCollation(pColumns[pCols[i]]?.collation));
	if (!collationsAgree || !isUnique(pCols, p.ref)) return null;
	return { kind: 'candidate', pCols, tCols };
}

/**
 * Compile the candidate-diff lookup mode's **candidate residual**: `select <T's primary key,
 * in backing-key order> from T where T.a_i = :pk_i`, reading `T` alone, so it answers whether
 * or not the `P` row at that key still exists. Built from a synthesized AST over `T`'s
 * schema-qualified name and planned through the full optimizer ({@link compileOverSources}),
 * so an index whose leading columns are `T`'s join columns turns it into a seek. `null` when
 * the key filter could not target `T`.
 */
function compileLookupCandidateResidual(
	ctx: MaterializedViewManagerContext,
	tSchema: TableSchema,
	backingPkSourceCols: readonly number[],
	tCols: readonly number[],
): CompiledResidual | null {
	const db = ctx as unknown as Database;
	const selectAst: AST.SelectStmt = {
		type: 'select',
		columns: backingPkSourceCols.map(c => ({ type: 'column', expr: { type: 'column', name: tSchema.columns[c].name } })),
		from: [{ type: 'table', table: { type: 'identifier', name: tSchema.name, schema: tSchema.schemaName } }],
	};
	const analyzed = db.schemaManager.withSuppressedMaterializedViewRewrite(() => {
		const { plan } = ctx._buildPlan([selectAst], undefined, db._homeSchemaPath(tSchema.schemaName));
		// No join to classify, so no rule needs suppressing (unlike `ANALYSIS_DISABLED_RULES`).
		return ctx.optimizer.optimizeForAnalysis(plan, db) as BlockNode;
	});
	const tBase = relationBaseName(tSchema);
	const tRead = [...collectTableReferences(analyzed)].find(([, ref]) => ref.base === tBase);
	if (!tRead) return null;
	return compileSeekResidual(ctx, analyzed, tRead[0], tCols, 'pk');
}

/**
 * Determinism gate shared by the join arms: every residual must reproduce exactly what
 * `select <body>` returns, so a volatile projection (random()/now()/volatile UDF) is a HARD
 * reject — the arm-specific diagnostic survives instead of falling to the floor's generic one.
 */
function assertDeterministicJoinProjection(
	mv: MaintainedTableSchema,
	rootAttrs: readonly Attribute[],
	producingByAttrId: Map<number, ScalarPlanNode>,
): void {
	for (const attr of rootAttrs) {
		const producing = attr ? producingByAttrId.get(attr.id) : undefined;
		if (!producing) continue; // a bare passthrough column has no producing expr to check
		const det = checkDeterministic(producing);
		if (!det.valid) {
			throw cannotMaterialize(mv.name,
				`it projects a non-deterministic expression (${det.expression}); a row-time backing value must be reproducible from the source rows`);
		}
	}
}

/** One base table reference of a join body with its attribute → source-column map (a bare
 *  `TableReferenceNode`, so output-column index == source-column index). */
interface JoinRefInfo {
	readonly ref: TableReferenceNode;
	readonly attrToCol: Map<number, number>;
}

/** An `ON` equality usable as a key pair: the left input's source column and the right
 *  input's, compared under a collation and type that keep a key unique on either side. */
interface KeyEquiPair {
	readonly leftCol: number;
	readonly rightCol: number;
}

/** The two inputs of a join and its usable key pairs. */
interface KeyEquiJoinInputs {
	readonly left: JoinRefInfo;
	readonly right: JoinRefInfo;
	readonly pairs: readonly KeyEquiPair[];
}

/** Which inputs a join type preserves — the sides a backing key may be read from (the other
 *  side's columns are NULL-extended, or absent from the output). `null` for a join type the
 *  shared-key arm does not admit: `full` (neither side keys every row) and `cross` (no `ON`
 *  equi-pairs). */
function preservedJoinSides(joinType: JoinType): { readonly left: boolean; readonly right: boolean } | null {
	switch (joinType) {
		case 'inner': return { left: true, right: true };
		case 'left':
		case 'semi':
		case 'anti': return { left: true, right: false };
		case 'right': return { left: false, right: true };
		default: return null;
	}
}

/**
 * Build a `'shared-key-join'` plan for a body joining two tables on a key unique on both
 * (`select … from L [left|right] join R on R.k = L.k`, `… where [not] exists (select … from R
 * where R.k = L.k)`), or return `null` on a shape mismatch — the caller then tries
 * {@link buildJoinResidualPlan}, then the floor. See {@link SharedKeyJoinPlan} and
 * `docs/mv-maintenance.md` § `'shared-key-join'`.
 *
 * Gates: two distinct base tables, one join, no aggregate; join type inner / left / right /
 * semi / anti; every backing-PK column resolves to a column of a side the join preserves and
 * lands on its own `ON` equi-pair whose two columns share a logical type and a collation that
 * refines both columns' declared collations; and the paired columns are a unique key of each
 * table (`isUnique` — a primary key or a non-partial UNIQUE over NOT NULL columns). A
 * non-deterministic projection is the one hard reject; a non-deterministic `ON` or `WHERE`
 * returns `null` (the floor applies the pragma-gated whole-body reject).
 */
export function buildSharedKeyJoinPlan(
	ctx: MaterializedViewManagerContext,
	mv: MaintainedTableSchema,
	analyzed: BlockNode,
	tableRefs: TableReferenceNode[],
): MaintenancePlan | null {
	if (tableRefs.length !== 2) return null;
	if (countJoins(analyzed) !== 1 || findAggregate(analyzed)) return null;
	const join = findLogicalJoin(analyzed);
	if (!join) return null;
	// NOTE: a cross join keyed in the WHERE (`from l cross join r where l.k = r.k`) has no `ON`
	// equi-pairs and floors here; if such bodies (or comma joins, once parsed) matter, also read
	// equi-pairs from a Filter directly above an inner/cross join.
	const preserved = preservedJoinSides(join.joinType);
	if (!preserved) return null;
	if (join.condition && !checkDeterministic(join.condition).valid) return null;

	const producingByAttrId = collectProducingExprs(analyzed);
	const refInfos = joinRefInfos(tableRefs);
	const inputs = collectKeyEquiPairs(join, refInfos, producingByAttrId);
	if (!inputs) return null;
	const sourceBase = relationBaseName(inputs.left.ref.tableSchema);
	const lookupBase = relationBaseName(inputs.right.ref.tableSchema);
	if (sourceBase === lookupBase) return null; // self-join → floor

	const backing = requireBackingTable(ctx, mv);
	const backingPkDefinition = resolveBackingPkColumns(backing, ctx.getCollationResolver());
	const rootAttrs = relationalAttributes(analyzed);
	if (!rootAttrs) return null;

	const keyCols = mapBackingKeyToPairs(backingPkDefinition, rootAttrs, producingByAttrId, inputs, preserved);
	if (!keyCols) return null;
	const { leftKeyCols, rightKeyCols } = keyCols;
	if (!isUnique(leftKeyCols, inputs.left.ref) || !isUnique(rightKeyCols, inputs.right.ref)) return null;

	assertDeterministicJoinProjection(mv, rootAttrs, producingByAttrId);
	const hasWhere = collectBodyFilters(analyzed).length > 0;
	if (hasWhere && bodyWhereIsNonDeterministic(analyzed)) return null;

	// The residual pins BOTH references to the key, so each side is a key seek whatever join
	// order the optimizer picks. A filter below the right input is sound for every admitted join
	// type: the right row at the key is the only right row that could match.
	const residual = compileResidualOnAll(ctx, analyzed, [
		{ relationKey: relationKeyOf(inputs.left.ref), keyColumns: leftKeyCols },
		{ relationKey: relationKeyOf(inputs.right.ref), keyColumns: rightKeyCols },
	], 'pk');
	if (!residual) return null;

	// ── Cost gate (parity with the other residual arms) ──
	const soundStrategies: MaintenanceStrategy[] = ['residual-recompute'];
	const sourceStats = estimateMaintenanceStats(ctx, inputs.left.ref.tableSchema, backing.columns.length, hasWhere);
	sourceStats.residualExecutionCost = residual.cost;
	const estimatedChangeCardinality = Math.max(1, sourceStats.tableRows * 0.01);
	const chosenStrategy = selectMaintenanceStrategy(soundStrategies, estimatedChangeCardinality, sourceStats);
	if (chosenStrategy !== 'residual-recompute') {
		throw new QuereusError(
			`Internal error: cost gate selected unwired strategy '${chosenStrategy}' for materialized view '${mv.name}'`,
			StatusCode.INTERNAL,
		);
	}

	return {
		kind: 'shared-key-join',
		mv,
		sourceBase,
		backingSchema: mv.schemaName,
		backingTableName: mv.name,
		chosenStrategy,
		sourceStats,
		binding: { kind: 'row', keyColumns: [...leftKeyCols] },
		residualScheduler: residual.schedulers,
		bindParamPrefix: 'pk',
		// The key columns are already in backing-PK order, so they are both the binding and
		// the backing-key source of each side.
		bindColumns: leftKeyCols,
		backingPkDefinition,
		backingPkSourceCols: leftKeyCols,
		lookupBase,
		lookupSide: { bindColumns: rightKeyCols, backingPkSourceCols: rightKeyCols },
	};
}

/**
 * The join's `ON` equi-pairs usable as key pairs, each resolved to a source column of the left
 * input's table and of the right input's, or `null` when none is. Which table reference is the
 * left input is read off the pairs, not off the reference order. A pair is dropped (it still
 * filters, it just cannot key) when either column does not resolve, when the two collations
 * differ, or when {@link pairKeepsKeysUnique} fails. Shared by the shared-key join arm (a key
 * unique on both sides) and the join-residual arm's candidate lookup mode (unique on the lookup
 * side).
 */
function collectKeyEquiPairs(
	join: JoinNode,
	refInfos: readonly JoinRefInfo[],
	producingByAttrId: Map<number, ScalarPlanNode>,
): KeyEquiJoinInputs | null {
	const leftAttrs = join.left.getAttributes();
	const rightAttrs = join.right.getAttributes();
	const extraction = extractEquiPairs(
		join.condition,
		new Set(leftAttrs.map(a => a.id)),
		new Set(rightAttrs.map(a => a.id)),
	);
	if (!extraction) return null;
	const attrById = new Map<number, Attribute>([...leftAttrs, ...rightAttrs].map(a => [a.id, a]));
	const resolve = (attrId: number): { refIndex: number; col: number } | undefined => {
		for (let i = 0; i < refInfos.length; i++) {
			const col = resolveTransitiveSourceCol(attrId, refInfos[i].attrToCol, producingByAttrId);
			if (col !== undefined) return { refIndex: i, col };
		}
		return undefined;
	};

	let leftIndex: number | undefined;
	let rightIndex: number | undefined;
	const pairs: KeyEquiPair[] = [];
	for (const pair of extraction.equiPairs) {
		if (!pair.collationsMatch) continue;
		const l = resolve(pair.leftAttrId);
		const r = resolve(pair.rightAttrId);
		if (!l || !r || l.refIndex === r.refIndex) continue;
		if (leftIndex !== undefined && (l.refIndex !== leftIndex || r.refIndex !== rightIndex)) continue;
		const lAttr = attrById.get(pair.leftAttrId)!;
		const rAttr = attrById.get(pair.rightAttrId)!;
		if (!pairKeepsKeysUnique(lAttr, rAttr, refInfos[l.refIndex].ref.tableSchema, l.col, refInfos[r.refIndex].ref.tableSchema, r.col)) continue;
		leftIndex = l.refIndex;
		rightIndex = r.refIndex;
		pairs.push({ leftCol: l.col, rightCol: r.col });
	}
	if (leftIndex === undefined || rightIndex === undefined) return null;
	return { left: refInfos[leftIndex], right: refInfos[rightIndex], pairs };
}

/**
 * True when an `ON` equality between `lAttr` and `rAttr` matches at most one row of a side at a
 * key that is unique on that side: both columns have the same logical type (a cross-type
 * equality can match several stored forms of one value), and the comparison collation refines
 * each column's declared collation — the collation its relation keys are unique under (a NOCASE
 * equality over a BINARY key would match both `'a'` and `'A'`). Checked for both columns, so it
 * holds whichever side the caller needs unique. The caller has already required
 * `collationsMatch`, so the comparison collation is either side's.
 */
function pairKeepsKeysUnique(
	lAttr: Attribute,
	rAttr: Attribute,
	lSchema: TableSchema,
	lCol: number,
	rSchema: TableSchema,
	rCol: number,
): boolean {
	if (lAttr.type.logicalType.name !== rAttr.type.logicalType.name) return false;
	const comparison = lAttr.type.collationName;
	return collationRefines(comparison, lSchema.columns[lCol]?.collation)
		&& collationRefines(comparison, rSchema.columns[rCol]?.collation);
}

/**
 * Map each backing-PK column, in backing-PK order, through the body's passthrough lineage to a
 * column of a side the join preserves and then to its own shared-key pair, yielding the key
 * columns of both inputs in backing-PK order. `null` when a backing-PK column resolves to no
 * preserved side (a NULL-extended column, a computed column) or to a column no unused pair
 * carries (a backing key wider than the shared key).
 */
function mapBackingKeyToPairs(
	backingPkDefinition: ReadonlyArray<BackingPkColumn>,
	rootAttrs: readonly Attribute[],
	producingByAttrId: Map<number, ScalarPlanNode>,
	inputs: KeyEquiJoinInputs,
	preserved: { readonly left: boolean; readonly right: boolean },
): { leftKeyCols: number[]; rightKeyCols: number[] } | null {
	const used = new Set<KeyEquiPair>();
	const leftKeyCols: number[] = [];
	const rightKeyCols: number[] = [];
	for (const d of backingPkDefinition) {
		const attr = rootAttrs[d.index];
		if (!attr) return null;
		const leftCol = preserved.left ? resolveTransitiveSourceCol(attr.id, inputs.left.attrToCol, producingByAttrId) : undefined;
		const rightCol = leftCol === undefined && preserved.right
			? resolveTransitiveSourceCol(attr.id, inputs.right.attrToCol, producingByAttrId)
			: undefined;
		const pair = inputs.pairs.find(p => !used.has(p)
			&& (leftCol !== undefined ? p.leftCol === leftCol : rightCol !== undefined && p.rightCol === rightCol));
		if (!pair) return null;
		used.add(pair);
		leftKeyCols.push(pair.leftCol);
		rightKeyCols.push(pair.rightCol);
	}
	if (leftKeyCols.length === 0) return null;
	return { leftKeyCols, rightKeyCols };
}

/**
 * Build a `'full-rebuild'` plan — the always-correct floor — for an MV whose body matches
 * no bounded-delta arm, or throw with a non-shape diagnostic. This is the fall-through
 * builder {@link tryBuildBoundedDeltaArm} routes to on a `null` (no bounded-delta arm fits).
 * See {@link FullRebuildPlan} and `docs/mv-maintenance.md` § Full-rebuild floor /
 * § Primary key inference.
 *
 * Rejections (none shape-based — the floor accepts general bodies):
 * - **bag** body with no provable unique key (`keysOf` over the optimized body root is
 *   empty) — there is no row identity to materialize on. `keysOf` already gates its
 *   all-columns fallback on `isSet`, so a non-empty result is a real key (a true column
 *   key OR the all-columns key of a provable set) and an empty result is exactly a bag.
 *   (A duplicate-producing body usually fails the set contract earlier, at create-fill.)
 * - **non-deterministic** body (any `random()`/`now()`/volatile UDF anywhere in the plan)
 *   without `pragma nondeterministic_schema` — no maintenance could keep it equal to its
 *   plain view (mirrors the per-arm determinism rejects and the DDL determinism gate);
 * - body with **no relational output** (degenerate);
 * - **size**: full-rebuild is the only sound strategy *and* the **largest** participating
 *   source exceeds the `materialized_view_rebuild_row_threshold` option
 *   ({@link isFullRebuildPathological}) — every DML write would re-scan that source.
 *   `0` disables the size reject (accept any size). Only when `attachesBody` (see
 *   {@link buildMaintenancePlan}); otherwise the plan records it as
 *   {@link FullRebuildPlan.oversized}.
 */
export function buildFullRebuildPlan(
	ctx: MaterializedViewManagerContext,
	mv: MaintainedTableSchema,
	analyzed: BlockNode,
	attachesBody = false,
): FullRebuildPlan {
	const db = ctx as unknown as Database;

	// Optimize the whole body ONCE — read-side MV rewrite suppressed so it reads its
	// sources, not the backing it populates — then derive the body's key + determinism
	// from, and compile its scheduler from, the SAME optimized plan.
	const optimized = db.schemaManager.withSuppressedMaterializedViewRewrite(
		() => ctx.optimizer.optimize(analyzed, db) as BlockNode,
	);
	const root = rootRelationalNode(optimized);
	if (!root) throw cannotMaterialize(mv.name, 'its body produced no relational output');

	// Backing key = the body's provable unique key. A bag (no provable key — a key-dropping
	// projection, a `union all` of overlapping inputs, …) has no row identity to key a
	// materialization on, so it must be a set. An all-columns pseudo-key is admitted only
	// when the body is provably a set (`keysOf` gates it on `isSet`); a bag with an
	// all-columns "key" still resolves to empty here and rejects, else duplicates would
	// collide on the backing key.
	//
	// One carve-out: a keyless body whose source key survives through value-preserving
	// passthrough lineage (the parallel-migration collation-weakening shape) is keyed on
	// the COARSENED lineage key instead of rejected — the same `deriveCoarsenedBackingKey`
	// derivation `deriveBackingShape` keyed the backing with, over the same fully-optimized
	// body, so the two agree by construction. Colliding rows then last-write-win under the
	// floor's collation-keyed `replace-all` diff (docs/materialized-views.md § Coarsened
	// backing keys); the create emitter owns the key-coarsening warning.
	if (keysOf(root).length === 0 && deriveCoarsenedBackingKey(root) === undefined) {
		throw cannotMaterialize(mv.name, 'its body has no provable unique key — it is a bag (e.g. a key-dropping '
			+ 'projection or a `union all` of overlapping inputs), so it must be a set');
	}

	// Whole-body determinism: a non-deterministic body can never be kept equal to its
	// plain view by any maintenance, so it is a hard reject unless the schema-determinism
	// gate is lifted. Mirrors the per-arm determinism rejects (and the DDL gate).
	if (!db.options.getBooleanOption('nondeterministic_schema')) {
		const nonDet = findNonDeterministic(analyzed);
		if (nonDet) {
			throw cannotMaterialize(mv.name, `its body is non-deterministic (${nonDet}); a materialized view body must be `
				+ 'reproducible to stay equal to its plain view (set `pragma nondeterministic_schema` to override)');
		}
	}

	// Every source the body reads (set-op legs, every join source, …) so a write to any of
	// them triggers a rebuild. Collected from the (pre-physical) analyzed plan, where every
	// source is a bare `TableReferenceNode` — the optimized plan may have wrapped them in
	// physical access nodes.
	const planRefs = [...collectTableReferences(analyzed).values()];
	const tableRefs = planRefs.map(r => r.node);
	const sourceBases = [...new Set(planRefs.map(r => r.base))];
	if (sourceBases.length === 0) throw cannotMaterialize(mv.name, 'its body reads no source table');

	const backing = requireBackingTable(ctx, mv);

	// ── Cost gate + size reject ──
	// Full-rebuild is the floor: an EMPTY sound set resolves to it (`selectMaintenanceStrategy`).
	// Cost the rebuild against the LARGEST participating source — every write re-evaluates the
	// whole body, so the largest source it scans governs whether the per-write rebuild is
	// pathological (e.g. a tiny driving table joined to a huge lookup gates on the lookup).
	// Re-resolve each source's CURRENT schema (the analyzed plan node may carry a pre-`analyze`
	// snapshot whose `statistics` predates the latest counts) so the size gate reflects the
	// live source size.
	const statsProvider = ctx.optimizer.getStats();
	let largestSchema = tableRefs[0].tableSchema;
	let largestRows = -1;
	for (const ref of tableRefs) {
		const live = liveSourceSchema(ctx, ref);
		const rows = statsProvider.tableRows(live) ?? DEFAULT_SOURCE_ROWS;
		if (rows > largestRows) { largestRows = rows; largestSchema = live; }
	}
	const sourceStats = estimateMaintenanceStats(ctx, largestSchema, backing.columns.length, /*hasPredicate*/ false);

	// Full-rebuild is the only sound strategy here, so a source past the configurable
	// threshold makes every write pathological. `0` disables the check.
	const rebuildThreshold = db.options.getNumberOption('materialized_view_rebuild_row_threshold');
	const oversized = isFullRebuildPathological(sourceStats, rebuildThreshold)
		? { source: `${largestSchema.schemaName}.${largestSchema.name}`.toLowerCase(), threshold: rebuildThreshold }
		: undefined;
	if (oversized && attachesBody) {
		throw cannotMaterialize(mv.name,
			`its only sound maintenance strategy is a full body rebuild, but its largest source '${oversized.source}' has `
				+ `~${sourceStats.tableRows} rows, over the materialized_view_rebuild_row_threshold (${rebuildThreshold}) — `
				+ `every write would re-scan it. Raise or disable the threshold `
				+ `(\`pragma materialized_view_rebuild_row_threshold = 0\`)`);
	}

	// Compile the whole optimized body once into a reusable scheduler (no key filter).
	const bodyScheduler = new Scheduler(emitPlanNode(optimized, new EmissionContext(db)));

	const chosenStrategy = selectMaintenanceStrategy([], Math.max(1, sourceStats.tableRows * 0.01), sourceStats);
	if (chosenStrategy !== 'full-rebuild') {
		throw new QuereusError(
			`Internal error: cost gate selected '${chosenStrategy}' for the full-rebuild floor of materialized view '${mv.name}'`,
			StatusCode.INTERNAL,
		);
	}

	return {
		kind: 'full-rebuild',
		mv,
		sourceBase: sourceBases[0],
		backingSchema: mv.schemaName,
		backingTableName: mv.name,
		chosenStrategy,
		sourceStats,
		bodyScheduler,
		sourceBases,
		oversized,
	};
}

/** A compiled key-filtered residual (both key-null forms) plus what one execution costs. */
export interface CompiledResidual {
	schedulers: KeyedResidual<Scheduler>;
	/** `getTotalCost()` of the optimized **seek** residual plan — feeds
	 *  {@link MaintenanceSourceStats.residualExecutionCost} so the residual↔rebuild
	 *  crossover is judged against what a residual run actually does (a seek when the
	 *  binding key is indexed, a whole-source scan when it is not). The null-key form is
	 *  left out: a NULL key tuple is the rare case. */
	cost: number;
}

/**
 * Compile the key-filtered residual for a binding into reusable {@link Scheduler}s: the
 * analyzed body with a key filter injected on `T`'s `TableReferenceNode` (parameterized
 * `${paramPrefix}0…`) in its seek form and — when a key column reads nullable — its
 * NULL-safe form, each optimized + emitted ({@link injectKeyFilterVariants}). Mirrors the
 * assertion evaluator's residual compilation (`database-assertions.ts`) so the two cannot
 * drift. Returns `null` if the key filter could not target `T` (the arm builder then falls
 * through to the full-rebuild floor).
 */
export function compileResidual(
	ctx: MaterializedViewManagerContext,
	analyzed: BlockNode,
	relKey: string,
	bindColumns: readonly number[],
	paramPrefix: 'gk' | 'pk',
): CompiledResidual | null {
	return compileKeyedResidual(ctx, injectKeyFilterVariants(analyzed, relKey, bindColumns, paramPrefix));
}

/**
 * {@link compileResidual} without the null-key form: for a caller that never binds a key tuple
 * with a NULL component (one would run the seek form and match nothing). Saves the second
 * optimize + emit pass.
 */
export function compileSeekResidual(
	ctx: MaterializedViewManagerContext,
	analyzed: BlockNode,
	relKey: string,
	bindColumns: readonly number[],
	paramPrefix: 'gk' | 'pk',
): CompiledResidual | null {
	return compileKeyedResidual(ctx, injectKeyFilterVariants(analyzed, relKey, bindColumns, paramPrefix), { seekOnly: true });
}

/**
 * {@link compileResidual} with the key filter injected on every target at once
 * ({@link injectKeyFilterVariantsOnAll}) — the shared-key join's residual, which pins both
 * inputs to one key. Returns `null` if any target could not be found.
 */
export function compileResidualOnAll(
	ctx: MaterializedViewManagerContext,
	analyzed: BlockNode,
	targets: readonly KeyFilterTarget[],
	paramPrefix: 'gk' | 'pk',
): CompiledResidual | null {
	return compileKeyedResidual(ctx, injectKeyFilterVariantsOnAll(analyzed, targets, paramPrefix));
}

/** Optimize + emit both key-null forms of an injected residual (the seek form alone with
 *  `seekOnly`); `null` passes through. */
function compileKeyedResidual(
	ctx: MaterializedViewManagerContext,
	variants: KeyedResidual<BlockNode> | null,
	opts: { readonly seekOnly?: boolean } = {},
): CompiledResidual | null {
	if (!variants) return null; // could not parameterize the residual → floor
	const seek = compileOverSources(ctx, variants.seek);
	if (opts.seekOnly || !variants.nullKey) return { schedulers: { seek: seek.scheduler }, cost: seek.cost };
	// NOTE: a nullable key costs a second optimize + emit pass here at plan build; if
	// plan-build time on modules that report NOT NULL unverified becomes noticeable,
	// compile the null-key form lazily on the first NULL key tuple.
	const nullKey = compileOverSources(ctx, variants.nullKey).scheduler;
	return { schedulers: { seek: seek.scheduler, nullKey }, cost: seek.cost };
}

/**
 * Optimize + emit a maintenance plan into a reusable {@link Scheduler}, with the
 * read-side MV rewrite suppressed: a residual or rebuild body maintains its own backing,
 * so it must stay over the sources rather than be answered from that backing.
 */
function compileOverSources(
	ctx: MaterializedViewManagerContext,
	block: BlockNode,
): { scheduler: Scheduler; cost: number } {
	const db = ctx as unknown as Database;
	const optimized = db.schemaManager.withSuppressedMaterializedViewRewrite(
		() => ctx.optimizer.optimize(block, db) as BlockNode,
	);
	return { scheduler: new Scheduler(emitPlanNode(optimized, new EmissionContext(db))), cost: optimized.getTotalCost() };
}

/**
 * Compile the WHOLE optimized body (no key filter, read-side rewrite suppressed) into a
 * reusable {@link Scheduler} — the residual arms' per-statement degrade-to-rebuild
 * escape ({@link ResidualArmCommon.fullRebuildScheduler}). Mirrors the floor's own
 * `bodyScheduler` compilation in {@link buildFullRebuildPlan}: run to completion against
 * live mid-transaction source state, its rows feed a single `'replace-all'` keyed diff.
 */
function compileWholeBodyScheduler(ctx: MaterializedViewManagerContext, analyzed: BlockNode): Scheduler {
	return compileOverSources(ctx, analyzed).scheduler;
}

/**
 * Build a `'prefix-delete'` plan for a single-source lateral-TVF fan-out body
 * (`select T.pk…, …, f.* from T cross join lateral tvf(<args over T>) f`), or return
 * `null` on a shape mismatch (the caller falls through to the full-rebuild floor). The
 * backing PK is the composite product key `(T.pk ∪ tvf-key)` that `keysOf` advertises
 * through the lateral join; the base PK is its leading prefix. See {@link PrefixDeletePlan}
 * and `docs/incremental-maintenance.md` § prefix-delete.
 *
 * Soundness gates (a mismatch on any returns `null` → floor): exactly one lateral TVF and
 * one join (no nested/multi TVF, no aggregate over the fan-out); the TVF advertises a
 * per-call key; the base PK projected and forming the **leading prefix** of the backing PK
 * with a non-empty TVF-key tail (so each base row's fan-out rows are individually
 * addressable and a by-prefix delete selects exactly one base row's slice). An `order by`
 * over the fan-out that reorders the composite key so the base PK no longer leads is a
 * `null` fall-through (the floor maintains it wholesale). The body's WHERE, if any, is part
 * of the residual (so an out-of-scope base row fans out to zero rows), exactly as in the
 * aggregate arm. A **non-deterministic** TVF / argument is the one hard reject (its
 * arm-specific determinism diagnostic must survive).
 */
export function buildLateralTvfPrefixDeletePlan(
	ctx: MaterializedViewManagerContext,
	mv: MaintainedTableSchema,
	analyzed: BlockNode,
	tableRef: TableReferenceNode,
	sourceBase: string,
): MaintenancePlan | null {
	// Exactly one lateral TVF and one join. A second base table is already excluded by
	// the single-source check upstream; this falls to the floor for a second TVF / chained
	// lateral join (`t join lateral tvf1 join lateral tvf2`).
	if (countNodeType(analyzed, PlanNodeType.TableFunctionCall) !== 1) return null;
	if (countJoins(analyzed) !== 1) return null;
	// An aggregate over the fan-out is a different shape → floor (the TVF route is taken
	// before the aggregate route, so an `... group by` over a lateral TVF lands here).
	if (findAggregate(analyzed)) return null;

	// Determinism: a residual must reproduce exactly what `select <body>` returns, so a
	// volatile TVF (or a volatile argument expression) is a HARD reject.
	const tvf = findTableFunctionCall(analyzed);
	if (!tvf) {
		// Unreachable — countNodeType(...) === 1 above guarantees one exists.
		throw new QuereusError(`Internal error: lateral TVF node not found for materialized view '${mv.name}'`, StatusCode.INTERNAL);
	}
	if (tvf.physical.deterministic === false) {
		throw cannotMaterialize(mv.name,
			`it fans out through a non-deterministic table-valued function '${tvf.functionName}' (a row-time fan-out must be reproducible from the base row)`);
	}
	for (const operand of tvf.operands) {
		const det = checkDeterministic(operand);
		if (!det.valid) throw cannotMaterialize(mv.name, `it passes a non-deterministic argument (${det.expression}) to the lateral table-valued function`);
	}

	// The lateral TVF must advertise a per-call key, so the composite product key is a
	// real column key `(base PK ∪ TVF key)` rather than the all-columns / `isSet`
	// fallback. Without one the fan-out rows are not individually addressable by a proper
	// key — the by-prefix delete + keyed upsert would be unsound — so fall to the floor.
	// `getType().keys` carries the validated advertisement (an out-of-range key
	// advertisement is dropped, leaving this empty), so it is the authoritative
	// "did the TVF advertise a usable key" signal.
	if (tvf.getType().keys.length === 0) return null;

	// Base T's PK source columns.
	const sourceSchema = tableRef.tableSchema;
	const sourcePkCols = sourceSchema.primaryKeyDefinition.map(d => d.index);
	if (sourcePkCols.length === 0) return null;

	// Backing table + its physical PK (the composite product key).
	const backing = requireBackingTable(ctx, mv);
	const backingPkDefinition = resolveBackingPkColumns(backing, ctx.getCollationResolver());

	// Map each output attribute to a base-T source column (or `undefined` for a TVF
	// output column). T's attributes pass through the join unchanged, so a base-PK
	// output column resolves to a T column while a TVF-key output column does not.
	const sourceAttrToCol = new Map<number, number>();
	tableRef.getAttributes().forEach((a, i) => sourceAttrToCol.set(a.id, i));
	const producingByAttrId = collectProducingExprs(analyzed);
	const rootAttrs = relationalAttributes(analyzed);
	if (!rootAttrs) return null;

	// Prefix soundness: the LEADING `basePrefixLen` backing-PK columns must each
	// project (transitively) a distinct base-T PK column, their set must equal the base
	// PK, and there must be a non-empty TVF-key tail. So the base PK is the leading
	// prefix of the composite product key and the by-prefix delete selects exactly one
	// base row's fan-out. A composite key that did not form this way falls to the floor.
	const basePrefixLen = sourcePkCols.length;
	if (backingPkDefinition.length <= basePrefixLen) return null;
	const basePkSet = new Set(sourcePkCols);
	const leadingSourceCols = new Set<number>();
	const backingPrefixSourceCols: number[] = [];
	for (let i = 0; i < basePrefixLen; i++) {
		const d = backingPkDefinition[i];
		const attr = rootAttrs[d.index];
		const sc = attr ? resolveTransitiveSourceCol(attr.id, sourceAttrToCol, producingByAttrId) : undefined;
		if (sc === undefined || !basePkSet.has(sc)) return null; // base PK not the leading prefix → floor
		// Soundness precondition for the binary prefix scan (the property
		// `prefix-delete-noncase-collation-regression-test` locks in): the backing base-PK
		// column MUST inherit the source PK column's collation. The btree orders this prefix
		// by `d.collation`, but the keyed diff's existing-slice read (`scanEffective` with
		// the base prefix, in `applyPrefixDelete`) early-terminates the prefix scan on a
		// BINARY compare (scan-layer.ts) — sound ONLY because source-PK uniqueness under that
		// collation collapses each collation class to a single binary value, so a base row's
		// fan-out rows are binary-homogeneous and contiguous. A backing collation MORE
		// permissive than the source's would let collation-equal/binary-different base rows
		// interleave and break that. The backing column derives its collation from the body
		// relation's type (deriveBackingShape), so a mismatch is an internal derivation bug —
		// fail loud rather than register an unsound plan.
		const backingColl = normalizeCollation(d.collation);
		const sourceColl = normalizeCollation(sourceSchema.columns[sc!]?.collation);
		if (backingColl !== sourceColl) {
			throw new QuereusError(
				`Internal error: materialized view '${mv.name}' backing base-PK column `
					+ `'${backing.columns[d.index]?.name ?? d.index}' has collation '${backingColl}' but its source `
					+ `primary-key column '${sourceSchema.columns[sc!]?.name ?? sc}' has collation '${sourceColl}'; `
					+ `the prefix-delete arm's binary prefix scan requires the backing base-PK column to inherit the `
					+ `source PK collation (see scan-layer.ts early-termination)`,
				StatusCode.INTERNAL,
			);
		}
		leadingSourceCols.add(sc!);
		backingPrefixSourceCols.push(sc!);
	}
	if (leadingSourceCols.size !== basePkSet.size) return null; // prefix does not cover the base PK → floor
	// The TVF-key tail must NOT re-use a base-PK column — else the fan-out rows would
	// not be distinguished and the "key" would be base-only (defensive: the product key
	// places the TVF key, a distinct relation's columns, in the tail). Otherwise → floor.
	for (let i = basePrefixLen; i < backingPkDefinition.length; i++) {
		const d = backingPkDefinition[i];
		const attr = rootAttrs[d.index];
		const sc = attr ? resolveTransitiveSourceCol(attr.id, sourceAttrToCol, producingByAttrId) : undefined;
		if (sc !== undefined && basePkSet.has(sc)) return null;
	}

	// Compile + cache the base-PK-keyed residual once (the body with `T.pk = :pk0 AND …`
	// injected on T). Re-run per affected base key against the live transaction; it
	// re-runs the lateral join + TVF for that single base row, fanning out to N rows.
	const relKey = relationKeyOf(tableRef);
	const residual = compileResidual(ctx, analyzed, relKey, sourcePkCols, 'pk');
	if (!residual) return null; // could not parameterize the residual → floor

	// ── Cost gate ──
	// The fan-out residual shares the residual-recompute cost shape (a key-filtered
	// re-execution of the body); the fan-out factor (rows per base key) is not known at
	// create, so we cost it as a residual and record the choice for substrate parity.
	// The synchronous reject-at-create / degrade-to-rebuild machinery stays dormant, as
	// it does for the other arms (a TVF whose fan-out is pathological is not detectable
	// without fan-out stats — deferred with the fanning-keyed-join follow-up).
	const soundStrategies: MaintenanceStrategy[] = ['residual-recompute'];
	const hasPredicate = collectBodyFilters(analyzed).length > 0;
	const sourceStats = estimateMaintenanceStats(ctx, sourceSchema, backing.columns.length, hasPredicate);
	sourceStats.residualExecutionCost = residual.cost;
	const estimatedChangeCardinality = Math.max(1, sourceStats.tableRows * 0.01);
	const chosenStrategy = selectMaintenanceStrategy(soundStrategies, estimatedChangeCardinality, sourceStats);
	if (chosenStrategy !== 'residual-recompute') {
		throw new QuereusError(
			`Internal error: cost gate selected unwired strategy '${chosenStrategy}' for materialized view '${mv.name}'`,
			StatusCode.INTERNAL,
		);
	}

	return {
		kind: 'prefix-delete',
		mv,
		sourceBase,
		backingSchema: mv.schemaName,
		backingTableName: mv.name,
		chosenStrategy,
		sourceStats,
		binding: { kind: 'row', keyColumns: [...sourcePkCols] },
		residualScheduler: residual.schedulers,
		bindParamPrefix: 'pk',
		bindColumns: sourcePkCols,
		backingPkDefinition,
		basePrefixLength: basePrefixLen,
		backingPrefixSourceCols,
	};
}

/**
 * Assemble {@link MaintenanceSourceStats} for the cost gate from the optimizer's
 * StatsProvider and tuning. `tableRows` / `distinctGroupsEstimate` come from the
 * provider (heuristic defaults when absent); `forwardBodyCost` is estimated from the
 * forward cost helpers (a scan + optional filter + projection of the source — the
 * covering-index body shape); `fallbackRatio` carries the detection kernel's
 * `deltaPerRowFallbackRatio` for the no-stats residual path.
 */
/**
 * The CURRENT `TableSchema` of a source `TableReferenceNode`, re-resolved through the
 * schema manager. A plan node captures the schema as of plan-build; a later `analyze`
 * replaces the catalog entry with one carrying fresh `statistics`, so the stale captured
 * schema would report pre-`analyze` row counts. Re-resolving keeps the floor's size gate
 * on the live source size. Falls back to the node's captured schema if the name no longer
 * resolves (it always should — the body planned).
 */
export function liveSourceSchema(ctx: MaterializedViewManagerContext, ref: TableReferenceNode): TableSchema {
	const captured = ref.tableSchema;
	return ctx._findTable(captured.name, captured.schemaName) ?? captured;
}

export function estimateMaintenanceStats(
	ctx: MaterializedViewManagerContext,
	sourceSchema: TableSchema,
	projectionCount: number,
	hasPredicate: boolean,
): MaintenanceSourceStats {
	const optimizer = ctx.optimizer;
	const statsProvider = optimizer.getStats();
	const tableRows = statsProvider.tableRows(sourceSchema) ?? DEFAULT_SOURCE_ROWS;
	const forwardBodyCost =
		seqScanCost(tableRows)
		+ (hasPredicate ? filterCost(tableRows) : 0)
		+ projectCost(tableRows, projectionCount);
	const stats: MaintenanceSourceStats = {
		tableRows,
		forwardBodyCost,
		fallbackRatio: optimizer.tuning.deltaPerRowFallbackRatio,
	};
	// `distinctValues` is an optional, per-column StatsProvider method. For the
	// covering-index shape the source PK is the grouping key; a single-column PK
	// yields a usable distinct-groups estimate (which only feeds the never-chosen-here
	// residual cost). Multi-column PKs leave it unset → residual takes the no-stats path.
	const pkDef = sourceSchema.primaryKeyDefinition;
	if (pkDef.length === 1 && statsProvider.distinctValues) {
		const pkColName = sourceSchema.columns[pkDef[0].index]?.name;
		if (pkColName !== undefined) {
			const distinct = statsProvider.distinctValues(sourceSchema, pkColName);
			if (distinct !== undefined) stats.distinctGroupsEstimate = distinct;
		}
	}
	return stats;
}
