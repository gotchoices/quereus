import { createLogger } from '../../../common/logger.js';
import type { PlanNode, RelationalPlanNode, ScalarPlanNode } from '../../nodes/plan-node.js';
import { isRelationalNode } from '../../nodes/plan-node.js';
import type { OptContext } from '../../framework/context.js';
import { JoinNode } from '../../nodes/join-node.js';
import { combineConjuncts, splitConjuncts } from '../../analysis/predicate-conjuncts.js';
import { collectPredicateAttributeIds } from '../../analysis/predicate-dependencies.js';
import { isCorrelatedSubquery, readsColumnsOf } from '../../cache/correlation-detector.js';
import { PlanNodeCharacteristics } from '../../framework/characteristics.js';
import { MAX_ROW_ESTIMATE, physicalSourceRows } from '../../util/row-estimates.js';
import { restoreOutputOrder } from '../../util/attr-order.js';

const log = createLogger('optimizer:rule:quickpick');

/**
 * Row count assumed for a relation whose size nobody knows, chosen so unknown
 * relations sort LAST in the base order: an unmeasured table may be enormous,
 * and starting a greedy tour from it is the expensive guess.
 *
 * `MAX_ROW_ESTIMATE` is the ceiling every real estimate is clamped to
 * (`clampRowEstimate`), so no known count can sort after an unknown one. It is
 * deliberately not `Infinity`: the base-order comparator subtracts two sizes,
 * and `Infinity - Infinity` is `NaN`, which makes `Array.prototype.sort`
 * behaviour implementation-defined for two unknown relations.
 */
const UNKNOWN_RELATION_ROWS = MAX_ROW_ESTIMATE;

/** One `and`-part of an ON condition. */
interface JoinConjunct {
  condition: ScalarPlanNode;
  /**
   * The relations it reads, as indices into `JoinGraph.relations`; they decide which
   * join applies it ({@link isDueAt}). Never empty, see {@link relationsReadBy}.
   */
  relations: ReadonlySet<number>;
}

interface JoinGraph {
  relations: RelationalPlanNode[];
  /** Every part of every ON condition of the spine, in written order. */
  conjuncts: JoinConjunct[];
}

/**
 * Flatten an INNER/CROSS join subtree into its leaves (relations) and the parts of its
 * ON conditions. Null when the subtree cannot be enumerated, or when it holds fewer
 * than three relations: `rule-join-greedy-commute` orders two.
 */
function extractJoinGraph(node: PlanNode): JoinGraph | null {
  const relations: RelationalPlanNode[] = [];
  const attrIdToRel = new Map<number, number>();
  const conditions: ScalarPlanNode[] = [];

  function addRelation(rel: RelationalPlanNode): void {
    const idx = relations.length;
    relations.push(rel);
    for (const attr of rel.getAttributes()) {
      attrIdToRel.set(attr.id, idx);
    }
  }

  // Enumeration covers INNER/CROSS spines only. A non-inner join anywhere in the
  // subtree abandons the whole graph — it must be a latched flag, NOT a sentinel
  // written into `relations`: the recursion continues in the ancestor frames after
  // a bail, so an emptied `relations` is refilled by the still-unvisited siblings
  // and a PARTIAL graph then looks like a complete one. That silently reordered a
  // join over the surviving relations and dropped the bailed subtree along with
  // every predicate touching it (wrong rows, or "No row context found for column").
  //
  // NOTE: bailing is stricter than necessary — a non-inner join could instead be
  // registered as ONE opaque leaf relation (its attributes are all this walk needs)
  // and the surviving spine still enumerated. That matters because
  // `rule-semi-join-pushdown` now routinely parks a semi join at the bottom of an
  // inner spine, so `a join b join c where a.x in (select …)` loses enumeration it
  // used to get. Revisit if a 3+-relation join under an `IN (SELECT …)` filter shows
  // up with a bad join order; `reorderHazard` already declines when such a leaf reads
  // a column of another relation.
  let bailed = false;

  function visit(n: PlanNode): void {
    if (bailed) return;
    if (n instanceof JoinNode) {
      if (n.getJoinType() !== 'inner' && n.getJoinType() !== 'cross') {
        bailed = true;
        return;
      }
      visit(n.getLeftSource());
      visit(n.getRightSource());
      const cond = n.getJoinCondition();
      if (cond) conditions.push(cond);
      return;
    }
    if (isRelationalNode(n)) {
      addRelation(n);
      return;
    }
    // Traverse generic children otherwise
    for (const c of n.getChildren()) visit(c);
  }

  visit(node);
  if (bailed || relations.length < 3) return null;

  // Split as written, not through `normalizePredicate`: that rewrites for truth value
  // only, and also inside operands, where the value counts (`(not not a) = 1` becomes
  // `a = 1`). The rebuilt joins normalize for themselves where they look for equi-pairs.
  const conjuncts = conditions.flatMap(splitConjuncts).map(condition => ({
    condition,
    relations: relationsReadBy(condition, attrIdToRel),
  }));
  return { relations, conjuncts };
}

/**
 * The relations `condition` reads, directly or through a subquery's correlation. A column
 * of an enclosing query belongs to none of them and is in scope at every join. A condition
 * that reads no relation at all is tied to the first one, so that one join applies it.
 */
function relationsReadBy(condition: ScalarPlanNode, attrIdToRel: ReadonlyMap<number, number>): ReadonlySet<number> {
  const read = new Set<number>();
  for (const attrId of collectPredicateAttributeIds(condition)) {
    const rel = attrIdToRel.get(attrId);
    if (rel !== undefined) read.add(rel);
  }
  return read.size > 0 ? read : new Set([0]);
}

/**
 * Why no order but the written one is safe for this graph, or undefined when any is.
 */
function reorderHazard({ relations, conjuncts }: JoinGraph): string | undefined {
  // Another order runs the writes in another order the user can see.
  if (relations.some(rel => PlanNodeCharacteristics.subtreeHasSideEffects(rel))) {
    return 'a relation has side effects';
  }
  // Another order evaluates a condition another number of times, over other rows.
  // A non-deterministic RELATION is no hazard: the written order re-runs one on the right
  // side of a join for each left row too (`rule-nested-loop-right-cache` never caches it).
  if (conjuncts.some(({ condition }) => !PlanNodeCharacteristics.isDeterministic(condition)
    || PlanNodeCharacteristics.subtreeHasSideEffects(condition))) {
    return 'a condition is non-deterministic or has side effects';
  }
  // A lateral source has to stay to the right of the relation it reads.
  // NOTE: orders that respect that are lost too. If a join with a lateral source shows up
  // with a bad order, have the tours skip a relation until the ones it reads are placed.
  if (relations.some(reader => isCorrelatedSubquery(reader)
    && relations.some(other => other !== reader && readsColumnsOf(reader, other)))) {
    return 'a relation reads a column of another one';
  }
  return undefined;
}

/**
 * True when the join of `left` and `right` (sets of relation indices) is the first place
 * in the plan where the conjunct can run. Exactly one join of any join tree over the
 * graph answers true, which is what keeps a condition from being lost or run twice.
 */
function isDueAt({ relations }: JoinConjunct, left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  let inLeft = 0;
  let inRight = 0;
  for (const rel of relations) {
    if (left.has(rel)) inLeft++;
    else if (right.has(rel)) inRight++;
    else return false;
  }
  // All on one side: a join in there applied it, unless that side is a bare relation.
  if (inRight === 0) return left.size === 1;
  if (inLeft === 0) return right.size === 1;
  return true;
}

/** Everything the join of `left` and `right` has to apply, or undefined for a cross product. */
function joinConditionFor(graph: JoinGraph, left: ReadonlySet<number>, right: ReadonlySet<number>): ScalarPlanNode | undefined {
  const due = graph.conjuncts.filter(c => isDueAt(c, left, right)).map(c => c.condition);
  return combineConjuncts(due) ?? undefined;
}

/**
 * True when some condition relates `left` to `right`. One that reads a single relation is
 * applied at their join too, but leaves it a cross product of what passes.
 */
function areConnected(graph: JoinGraph, left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  return graph.conjuncts.some(c => c.relations.size > 1 && isDueAt(c, left, right));
}

/**
 * The order the greedy tours start from: relation indices by ascending row
 * count, unknown sizes last, ties broken by relation index.
 *
 * Sizes come from the PHYSICAL property. This rule runs in the Physical pass,
 * *after* access-path selection, so a table-backed relation is an Alias /
 * Retrieve / IndexScan that stamps its row count into `computePhysical` and
 * declares no logical `estimatedRows` getter. Reading the logical getter here
 * made every relation look identically unknown, leaving the base order equal to
 * whatever order the relations happened to be flattened in — i.e. the order the
 * tables were written in the SQL.
 *
 * The `|| (a - b)` tie-break is what makes the result depend only on the graph:
 * `Array.prototype.sort` is stable in modern engines, but pinning the tie
 * explicitly keeps equal (and equally unknown) relations in a fixed order
 * regardless of engine, and keeps the comparator away from `NaN`.
 */
export function quickPickBaseOrder(relations: readonly RelationalPlanNode[]): number[] {
  const sizes = relations.map(r => physicalSourceRows(r.physical, r) ?? UNKNOWN_RELATION_ROWS);
  return [...relations.keys()].sort((a, b) => (sizes[a] - sizes[b]) || (a - b));
}

function estimatePlanCost(plan: RelationalPlanNode): number {
  // Use total cost, but apply penalties for cross products (no predicates between recent components)
  // and reward key-covered joins via lower estimatedRows coming from computePhysical.
  // Total cost already accumulates subtree costs; keep it as primary signal.
  // NOTE: `getTotalCost()` carries no storage latency — neither a leaf's
  // first-row `expectedLatencyMs` nor its per-row `expectedRowLatencyMs` reaches
  // a node's self-cost — so a tour is scored as if every relation were
  // in-process. Only `rule-join-physical-selection` prices latency, and only
  // per join. If a remote relation ever needs to be ordered by its latency,
  // add a drain term here (`latencyCost` in cost/index.ts); not done because
  // in-tree modules declare at most the in-process presets (`localDisk`,
  // `browserIdb`), and a database's tables usually share one backend.
  return plan.getTotalCost();
}

function buildLeftDeepPlan(order: number[], graph: JoinGraph): RelationalPlanNode {
  let current = graph.relations[order[0]];
  const chosen = new Set([order[0]]);
  for (const idx of order.slice(1)) {
    const cond = joinConditionFor(graph, chosen, new Set([idx]));
    current = new JoinNode(current.scope, current, graph.relations[idx], 'inner', cond);
    chosen.add(idx);
  }
  return current;
}

// Greedy bushy: repeatedly merge the pair of components with minimal estimated join cost
function buildBushyPlan(graph: JoinGraph): RelationalPlanNode {
  type Component = { members: Set<number>; plan: RelationalPlanNode };
  const components: Component[] = graph.relations.map((r, i) => ({ members: new Set([i]), plan: r }));

  while (components.length > 1) {
    let bestI = -1, bestJ = -1;
    let bestCost = Number.POSITIVE_INFINITY;
    let bestPlan: RelationalPlanNode | null = null;

    for (let i = 0; i < components.length; i++) {
      for (let j = i + 1; j < components.length; j++) {
        const a = components[i];
        const b = components[j];
        const cond = joinConditionFor(graph, a.members, b.members);
        const joined = new JoinNode(a.plan.scope, a.plan, b.plan, 'inner', cond);
        const cost = estimatePlanCost(joined);
        if (cost < bestCost) {
          bestCost = cost;
          bestI = i;
          bestJ = j;
          bestPlan = joined;
        }
      }
    }

    // Merge best pair
    const a = components[bestI];
    const b = components[bestJ];
    const merged: Component = { members: new Set([...a.members, ...b.members]), plan: bestPlan! };
    // Remove higher index first
    components.splice(bestJ, 1);
    components.splice(bestI, 1);
    components.push(merged);
  }

  return components[0].plan;
}

export function ruleQuickPickJoinEnumeration(node: PlanNode, context: OptContext): PlanNode | null {
  const qk = context.tuning.quickpick;
  if (!qk?.enabled) return null;
  if (!(node instanceof JoinNode)) return null;

  const graph = extractJoinGraph(node);
  if (!graph) return null;

  const hazard = reorderHazard(graph);
  if (hazard) {
    log('quickpick skipped: %s', hazard);
    return null;
  }

  const baselineCost = estimatePlanCost(node as unknown as RelationalPlanNode);
  if (baselineCost < (qk.minTriggerCost ?? 0)) return null;

  const maxTours = qk.maxTours ?? 100;
  let bestPlan: RelationalPlanNode | null = null;
  let bestCost = Number.POSITIVE_INFINITY;

  // Try multiple strategies: left-deep greedy from small bases and bushy greedy.
  const baseOrder = quickPickBaseOrder(graph.relations);

  const start = Date.now();
  let tours = 0;
  while (tours < maxTours && (Date.now() - start) <= (qk.timeLimitMs ?? 100)) {
    // Greedy NN tour: start with random among top-2 smallest
    const startIdx = baseOrder[Math.min(tours % 2, baseOrder.length - 1)];
    const remaining = new Set<number>(graph.relations.keys());
    remaining.delete(startIdx);
    const order: number[] = [startIdx];
    const chosen = new Set(order);

    while (remaining.size > 0) {
      let bestNext: number | null = null;
      let bestIncCost = Number.POSITIVE_INFINITY;

      for (const cand of remaining) {
        // Prefer connected joins; penalize cross-products
        const connected = areConnected(graph, chosen, new Set([cand]));
        const plan = buildLeftDeepPlan([...order, cand], graph);
        let cost = estimatePlanCost(plan);
        if (!connected) cost *= 10; // strong penalty for cross product
        if (cost < bestIncCost) {
          bestIncCost = cost;
          bestNext = cand;
        }
      }
      order.push(bestNext!);
      chosen.add(bestNext!);
      remaining.delete(bestNext!);
    }

    const plan = buildLeftDeepPlan(order, graph);
    const cost = estimatePlanCost(plan);
    if (cost < bestCost) {
      bestCost = cost;
      bestPlan = plan;
    }
    tours++;
  }

  // Bushy attempt (one per invocation)
  const bushy = buildBushyPlan(graph);
  const bushyCost = estimatePlanCost(bushy);
  if (bushyCost < bestCost) {
    bestCost = bushyCost;
    bestPlan = bushy;
  }

  if (!bestPlan) return null;
  // Always record diagnostics for visibility
  context.diagnostics.quickpick = { tours, bestCost };
  if (bestCost < baselineCost * 0.9) {
    log('QuickPick replaced join plan (%d -> %d)', baselineCost, bestCost);
    // A re-ordered spine carries the same attribute IDs (the leaf relations are
    // reused verbatim) but concatenates them in the tour's order, so the output
    // POSITIONS move. Positional consumers — a bare `select *` whose identity
    // projection was elided, `insert ... select`, set-operation branches — would
    // read the wrong column, so the chosen plan is capped with the written order
    // restored above it (OPT-065).
    return restoreOutputOrder(bestPlan, node.getAttributes().slice(), node.scope);
  }
  return null;
}


