/**
 * Rule: Predicate Pushdown (characteristic-driven)
 *
 * Goal: Move Filter predicates downward across safe commuting nodes (Sort, Distinct, Alias, Project)
 * and into the Retrieve pipeline boundary so modules can execute or exploit them.
 *
 * Safe moves implemented now:
 * - Across Sort: always safe (ordering unaffected by selection)
 * - Across Distinct: safe for selection predicates (commute)
 * - Across Alias: safe because AliasNode only renames relationName; attribute IDs are unchanged
 * - Across Project: per conjunct — a conjunct moves below unchanged (ids are preserved by
 *   design) unless it reads an id the Project's subtree mints, typically a computed
 *   column's own output id; a conjunct correlating onto an enclosing query's row still
 *   moves (see canPushBelowProject). What cannot move stays in a residual Filter above
 * - Into Retrieve: wrap Retrieve.source with a Filter — EXCEPT when the Retrieve already
 *   carries an index-style moduleCtx (see the guard in tryPushDown), because that access
 *   path is already committed and `Retrieve.source` is no longer read at physicalization
 *
 * Non-moves (for now):
 * - Across Limit/Offset (changes semantics)
 * - Across Aggregate/Window (requires deeper analysis)
 *
 * Join and set operations are handled by SEPARATE rules — `rule-join-predicate-pushdown`
 * and `rule-set-operation-predicate-pushdown` — because those cases are "split a
 * predicate and distribute the parts per input", not "slide one Filter past one
 * commuting node". A conjunct either rule drops onto a branch is picked up here and
 * carried across that branch's Alias / Project / into its Retrieve.
 */

import { createLogger } from '../../../common/logger.js';
import type { PlanNode, RelationalPlanNode } from '../../nodes/plan-node.js';
import { isRelationalNode } from '../../nodes/plan-node.js';
import type { OptContext } from '../../framework/context.js';
import type { Scope } from '../../scopes/scope.js';
import { PlanNodeType } from '../../nodes/plan-node-type.js';
import { FilterNode } from '../../nodes/filter.js';
import { SortNode } from '../../nodes/sort.js';
import { DistinctNode } from '../../nodes/distinct-node.js';
import { ProjectNode } from '../../nodes/project-node.js';
import { RetrieveNode } from '../../nodes/retrieve-node.js';
import { AliasNode } from '../../nodes/alias-node.js';
import { PlanNodeCharacteristics } from '../../framework/characteristics.js';
import type { ScalarPlanNode } from '../../nodes/plan-node.js';
import { normalizePredicate } from '../../analysis/predicate-normalizer.js';
import { collectPredicateAttributeIds } from '../../analysis/predicate-dependencies.js';
import { collectDefinedAttrIds } from '../../analysis/equi-correlation.js';
import { splitConjuncts, combineConjuncts } from '../../analysis/predicate-conjuncts.js';
import { collectBindingsInExpr } from '../../analysis/binding-collector.js';
import { extractConstraints, createTableInfoFromNode } from '../../analysis/constraint-extractor.js';
import { isIndexStyleContext } from '../shared/index-style-context.js';

const log = createLogger('optimizer:rule:predicate-pushdown');

export function rulePredicatePushdown(node: PlanNode, _context: OptContext): PlanNode | null {
	// Only act on Filter nodes
	if (node.nodeType !== PlanNodeType.Filter) return null;

	const filter = node as FilterNode;
	const normalized = normalizePredicate(filter.predicate);

	// If no relational child, nothing to do
	if (!isRelationalNode(filter.source)) return null;

	const pushed = tryPushDown(filter.source, normalized, filter.scope);
	if (!pushed) return null;

	return pushed;
}

function tryPushDown(child: RelationalPlanNode, predicate: ScalarPlanNode, scope: Scope): PlanNode | null {
	// Refuse to push past any child whose own subtree carries a write — moving
	// the Filter below it changes which input rows reach the side-effect
	// subtree (rejecting fewer rows above means more side-effect executions).
	if (PlanNodeCharacteristics.subtreeHasSideEffects(child)) {
		log('predicate-pushdown skipped: child subtree has side effects');
		return null;
	}

	// Reach a Retrieve boundary: insert only the supported portion inside pipeline
	if (child instanceof RetrieveNode) {
		// Once ruleGrowRetrieve has equipped this Retrieve with an index-style context,
		// ruleSelectAccessPath physicalizes from moduleCtx alone and never reads
		// `source` — a predicate pushed in here would be silently dropped. Decline;
		// the Filter stays above the Retrieve, where grow-retrieve can still absorb it
		// into a fresh access-plan probe (which residualizes what the module declines).
		if (isIndexStyleContext(child.moduleCtx)) {
			log('Retrieve already committed to an index-style access plan; not pushing');
			return null;
		}

		log('Pushing predicate into Retrieve pipeline (supported-only)');
		const tableInfo = createTableInfoFromNode(child.tableRef, `${child.tableRef.tableSchema.name}`);
		const extraction = extractConstraints(predicate, [tableInfo]);
		const supported = extraction.supportedPredicateByTable?.get(tableInfo.relationKey);

		if (!supported) {
			log('No supported portion for this retrieve; not pushing');
			return null;
		}

		const newInner = new FilterNode(child.source.scope, child.source, supported);
		const newBindings = [
			...(child.bindings ?? []),
			...collectBindingsInExpr(supported, child.tableRef)
		];
		const updatedRetrieve = child.withPipeline(newInner, child.moduleCtx, newBindings);

		// If the supported portion equals the whole filter, remove original filter; else keep residual above
		if (!extraction.residualPredicate) {
			return updatedRetrieve;
		}
		return new FilterNode(scope, updatedRetrieve as unknown as RelationalPlanNode, extraction.residualPredicate);
	}

	// Across AliasNode (view boundary)
	if (child instanceof AliasNode) {
		log('Pushing predicate below AliasNode');
		const under = child.source;
		const newUnder = new FilterNode(under.scope, under, predicate);
		return new AliasNode(child.scope, newUnder, child.alias);
	}

	// Across Sort
	if (child instanceof SortNode) {
		log('Pushing predicate below Sort');
		const under = child.source;
		const newUnder = new FilterNode(under.scope, under, predicate);
		return new SortNode(child.scope, newUnder, child.sortKeys);
	}

	// Across Distinct
	if (child instanceof DistinctNode) {
		log('Pushing predicate below Distinct');
		const under = child.source;
		const newUnder = new FilterNode(under.scope, under, predicate);
		return new DistinctNode(child.scope, newUnder);
	}

	// Across Project: per conjunct, see canPushBelowProject
	if (child instanceof ProjectNode) {
		return pushAcrossProject(child, predicate, scope);
	}

	// Default: do not push across other nodes
	return null;
}

/**
 * Split `predicate` across `project`: every conjunct `canPushBelowProject` admits goes
 * into a Filter over its source; the rest stays in a residual Filter above. Null when no
 * conjunct can move. A residual re-visited over the rebuilt Project finds nothing
 * movable, which terminates the rule.
 */
function pushAcrossProject(project: ProjectNode, predicate: ScalarPlanNode, scope: Scope): PlanNode | null {
	const sourceAttrIds = new Set(project.source.getAttributes().map(a => a.id));
	// Only a conjunct carrying an id from outside the Project's input needs the
	// subtree walk, which is the uncommon path — so pay for it at most once, lazily.
	// NOTE: collectDefinedAttrIds descends `getChildren()` only, while the sibling walk
	// in cache/correlation-detector.ts (`collectDefinedAttributes`) deliberately covers
	// `getRelations()` as well. A node exposing a relational input ONLY through
	// getRelations() would hide the ids it mints from this set, and canPushBelowProject
	// would read them as outer-scope and admit the conjunct — the unsafe direction.
	// Every such node today is DML/DDL (InsertNode / DeleteNode / DmlExecutorNode /
	// ConstraintCheckNode hide their TableReference per OPT-009), and tryPushDown has
	// already declined on `subtreeHasSideEffects`; LensAuxiliaryAccessNode.auxScan's
	// fresh ids are nameable by no predicate until rule-lens-auxiliary-access splices
	// them, and that rule is registered ahead of this one. Widen the walk to
	// getRelations() if a side-effect-free node ever hides a relational input.
	let definedAttrIds: Set<number> | undefined;
	const definedBelow = (): Set<number> => (definedAttrIds ??= collectDefinedAttrIds(project));

	const pushable: ScalarPlanNode[] = [];
	const residual: ScalarPlanNode[] = [];
	for (const conjunct of splitConjuncts(predicate)) {
		(canPushBelowProject(conjunct, sourceAttrIds, definedBelow) ? pushable : residual).push(conjunct);
	}
	if (pushable.length === 0) return null;

	log('Pushing %d/%d conjunct(s) below Project', pushable.length, pushable.length + residual.length);
	const under = project.source;
	const newUnder = new FilterNode(under.scope, under, combineConjuncts(pushable)!);
	// Rebuild Project with same projections over the filtered source,
	// preserving the original attribute IDs — a computed projection would
	// otherwise be assigned a fresh attribute ID, stranding upstream
	// column references that still point at the old one.
	const newProject = new ProjectNode(project.scope, newUnder, project.projections, undefined, project.getAttributes(), project.preserveInputColumns);
	if (residual.length === 0) return newProject;
	return new FilterNode(scope, newProject, combineConjuncts(residual)!);
}

/**
 * May this conjunct move below `project`? Each attribute id it needs in scope falls
 * into one of three kinds, and only the middle one refuses the move:
 *
 * - **In the Project's input** — safe. Attribute ids are preserved across the move,
 *   so the reference reads the same attribute below as above.
 * - **Defined somewhere in the Project's subtree, but not in its input** — refuse.
 *   That is the Project's own output id for a computed or re-aliased column, or an
 *   attribute of a deeper node the Project does not expose; pushing below the node
 *   that mints the id strands the reference at runtime with "No row context found
 *   for column …".
 * - **Defined nowhere in the Project's subtree** — a correlated reference onto an
 *   enclosing query's row. Safe. A Project is not a correlation boundary: such a
 *   reference resolves by attribute id off the live runtime context stack, and
 *   moving the Filter from just above the Project to just below it does not change
 *   which outer row context is installed, so it resolves identically either side.
 *
 * The dependency set spans sub-query operands too: a correlated reference inside
 * `exists (…)` reads an attribute exactly like a top-level one does. A conjunct with
 * no column reference at all (`:p > 0`) passes vacuously.
 *
 * NOTE: a column the Project repeats (`select id as x, id as y`) gets a fresh id at its
 * second position (`uniqueOutputId`), so a conjunct on `y` is refused here although it
 * reads one source column. If that shape ever matters, map the fresh id back to its
 * projection's column reference before the check.
 */
function canPushBelowProject(
	conjunct: ScalarPlanNode,
	sourceAttrIds: ReadonlySet<number>,
	definedBelow: () => ReadonlySet<number>,
): boolean {
	for (const id of collectPredicateAttributeIds(conjunct)) {
		// Order matters: `definedBelow()` CONTAINS the Project's input, so the first
		// kind has to be taken before the second, not after.
		if (sourceAttrIds.has(id)) continue;
		if (definedBelow().has(id)) return false;
	}
	return true;
}
