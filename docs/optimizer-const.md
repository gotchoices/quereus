# Titan Optimizer – Constant Folding & Constant-Dependency Resolution

> **Stability: Internal** — see [Stability Tiers](stability.md#tiers).

This document describes the design, data-flow, and implementation of constant folding in Titan. It assumes familiarity with `README.md` and `docs/runtime.md`.

Implementation status: Implemented as a dedicated pre-optimization pass (Pass 0) in the optimizer’s multi-pass framework. Both scalar and relational constant folding are live. See “Pass 0: Constant Folding” in `docs/optimizer.md`.

The goal is to make any scalar or relational sub-tree that is functionally constant collapse to a `LiteralNode` or a `TableLiteralNode`, using one evaluation engine — the existing runtime.

---
## 1. Definitions

| Term            | Meaning                                                                                     |
|-----------------|---------------------------------------------------------------------------------------------|
| *pure*          | The node never mutates database or VM state.                                                |
| *deterministic* | Given identical inputs the node always returns the same output.                             |
| *functional*    | `pure` **and** `deterministic`.  A functional node is safe to fold.                         |

`functional` is not a stored property; it is derived as `deterministic && readonly`. Use `PlanNode.isFunctional(physical)`:
```ts
// plan-node.ts
public static isFunctional(physical: PhysicalProperties): boolean {
  return (physical.deterministic !== false) && (physical.readonly !== false);
}
```
A helper `isFunctional(node)` returns the effective value.

---
## 2. ConstInfo – bottom-up classification

During a single post-order DFS every `PlanNode` is assigned a `ConstInfo`:
```ts
/* not exported – internal to folding pass */
interface ConstInfoConst { kind: 'const'; node: PlanNode; }
interface ConstInfoDep   { kind: 'dep';   deps: Set<AttributeId>; }
interface ConstInfoVar   { kind: 'non-const'; }

type ConstInfo = ConstInfoConst | ConstInfoDep | ConstInfoVar;
```
Rules (scalar nodes):
1. `LiteralNode` → `const` with its value.
2. `ColumnReference(attrId)` → `dep` with `{attrId}`.
3. Any other scalar node
   - If *not* functional → `non-const`.
   - Else inspect children:
     • If all children `const`  → evaluate immediately (see §4) → `const`.
     • If all children ∈ {`const`,`dep`} → `dep` with union of child `deps`.
     • Otherwise → `non-const`.

Relational nodes are initially `non-const`; attributes produced will be analysed in the top-down pass.

The `Map<PlanNodeId, ConstInfo>` is stored on the pass context.

---
## 3. Propagating constant attributes (top-down)

We now walk the *relational* tree from root to leaves carrying a set
`knownConstAttrs: Set<AttributeId>`.

For a relational node `R` with output attributes `A₀…Aₙ`:
1. For each projection / column-producing expression `Eᵢ`:
   - Look up `ConstInfo` of `Eᵢ`.
   - If `kind === 'const'`           → mark `Aᵢ` constant.
   - If `kind === 'dep'` and `deps ⊆ knownConstAttrs` → we can now fold `Eᵢ` (evaluate & replace) and mark `Aᵢ` constant.
2. After processing, add all newly constant `Aᵢ` to `knownConstAttrs` and recurse to child relations, translating attribute IDs through projection / join mapping.

The pass converges in a single traversal because the set of constant attributes only grows and every node is visited once.

---
## 4. Evaluation via runtime

When we decide to fold a scalar expression `expr`:
```ts
const instr   = emitPlanNode(expr, new EmissionContext(db /* temp */));
const sched   = new Scheduler(instr);
const rtCtx: RuntimeContext = {
  db, stmt: null, params: {},
  context: new RowContextMap(), tableContexts: new Map(),
  enableMetrics: false
};
const out  = sched.run(rtCtx);   // MaybePromise — the pass is synchronous and does NOT await
const lit  = new LiteralNode(expr.scope, {type: 'literal', value: out});
```
Notes
- There is **no special row context**.  Column references resolve because they're replaced only when their source attribute is already folded to a literal, thus no `ColumnReferenceNode` survives evaluation.
- The pass runs synchronously, so when the scheduler returns a Promise the **`LiteralNode` holds a still-pending Promise as its value** (`const-pass.ts`, `replaceBorderNodes`). The emitter awaits it at runtime (`runtime/emit/literal.ts`). A constant call of an asynchronous function is the case that does this.
- **A scalar that reads a relation is not folded** (a scalar subquery, `exists`, `in (select …)`; `readsRelation` in `const-pass.ts`), only the relation inside it (§5). Its evaluation is asynchronous, so folding would give the planner no value, and it would start a subquery of any size at plan time, outside the [work limit](runtime-work-limit.md) and even for a statement that is prepared and never run.
- Consequently a `LiteralNode` is **not** automatically a plan-time constant. Any planner code reading `literalNode.expression.value` must reject a pending Promise. Both shared accessors live in `planner/analysis/predicate-shape.ts`; use whichever matches what you already hold, and never read `expression.value` directly:
  - `planTimeLiteralValue(node: ScalarPlanNode)` — for a scalar plan node of unknown type; also returns `undefined` when the node is not a literal at all.
  - `literalValue(expr: AST.LiteralExpr)` — the primitive, for callers already holding a `LiteralNode` (or its AST expression).
  - Both return `undefined` for "not usable at plan time". SQL `NULL` comes back as `null`, so the two stay distinguishable.
- Treating a promise-valued literal as a constant has produced both crashes (`bug-constant-subquery-literal-crashes-predicate-rewrite`) and wrong results (`bug-constant-subquery-literals-collide-in-cse`, where the expression fingerprinter canonicalized every promise-valued literal to the same string and common-subexpression elimination collapsed `(select 1)` and `(select 2)`, which were folded to such literals at the time, into one computation). The fingerprinter's rule is the general one: a literal with no plan-time value gets a per-node-unique fingerprint, disabling CSE for it rather than guessing.
- Any exception aborts folding and leaves the original node untouched.

---
## 5. Folding relational constants

Relational subtrees classified as `const` are replaced with `TableLiteralNode` via **deferred materialization**:

1. The relational subtree is emitted into an instruction tree and a `Scheduler` is created.
2. A `FoldedRelation` (`runtime/folded-relation.ts`) wraps execution. The first read in an execution starts the scheduler and yields each row as it is produced, keeping a copy; later reads replay the kept rows and continue from there, so a read that stops early (`exists`, `limit`) neither waits for the whole relation nor makes the next read start again. A finished evaluation answers every later read of the plan. An unfinished one is closed when its execution ends (`RuntimeContext.foldedEvaluations`).
3. A `TableLiteralNode` is constructed over it, preserving the original node's `RelationType` and attribute IDs (via `predefinedAttributes`).

This keeps the optimizer synchronous while deferring actual execution to first runtime access. Attribute ID preservation ensures parent `ColumnReference` nodes continue to resolve correctly.

**What gets folded:**
- `VALUES` clauses with all-literal cells
- Constant subqueries (`SELECT 1+2, 'hello'`) — Project over SingleRow with const expressions
- Deterministic TVF calls with constant arguments (e.g., `query_plan('SELECT 1')`)
- Any functional relational node whose entire child subtree is const

**What does NOT get folded:**
- Anything referencing actual tables (`Retrieve` nodes are non-const)
- Non-deterministic expressions (`random()`, `datetime('now')`)
- Mutating operations (marked `readonly: false`)
- Void-type nodes (e.g., `Block`) — border detection recurses through these to find inner foldable nodes

---
## 5a. Type-driven scalar simplification

Some expressions are decided by their operands' types or by a literal operand, though no operand is constant: `x is null` over a column that can never be NULL, or `p or false`. Runtime evaluation cannot fold them, so `planner/analysis/scalar-simplify.ts` rewrites them by rule. The pass applies it to every node on its way back up from replacing border nodes (`replaceBorderNodes`, post-order), so a node sees its children already folded and simplified, and later passes, including the equi-pair extraction that picks hash and merge joins, see only the result.

| Shape | Becomes | Condition |
|---|---|---|
| `x is null` | `false` | `x`'s type is not nullable; `x` carries no write |
| `x is not null` | `true` | same |
| `p and false`, `false and p` | `false` | `p` carries no write |
| `p or true`, `true or p` | `true` | same |
| `p and true`, `true and p`, `p or false`, `false or p` | `p` | `p`'s type is BOOLEAN (AND/OR always yield a boolean: `5 or false` is true, not 5) |
| `Filter(x, true)` | `x` | — |

Result column names do not change: an unaliased select-list or RETURNING item keeps the name its built node gave it when a rewrite replaces its expression (`ProjectNode` and `ReturningNode` take an unaliased column's name from the attributes they are rebuilt with), so `select k is null` stays the column `k is null` though its expression is now `false`, and `select 1 + 1` stays `1 + 1`.

The literal operand is any literal holding a non-NULL plan-time value, read by SQL truthiness (`isTruthy`), so `1 = 0` folded to `false` by the pass itself takes part. A NULL literal is no identity element and is left alone; a literal still holding a pending Promise (§4) has no plan-time value and is left alone too. The three-valued logic holds for every `p`, NULL included: `false and NULL` is false and `true or NULL` is true. A dropped operand is no longer evaluated, so a runtime error it would have raised goes with it; SQL leaves evaluation order to the engine, and the runtime's own short-circuit already skips the right operand in the same cases.

The motivating shape is the NULL-safe key equality `r.k = l.k or (r.k is null and l.k is null)`, which a decomposition lens's read body and the view-write correlations emit (`captureKeyEquality`, `planner/mutation/capture-correlation.ts`). When either key is verified NOT NULL, its `is null` folds to false, the conjunction folds to false, and the condition becomes the plain `r.k = l.k`, which plans as a merge or hash join instead of a nested loop. Over two nullable keys the condition is kept.

**Soundness rests on the type.** `nullable: false` must mean that no evaluation of the expression yields NULL (docs/types-inference.md § Declared and verified nullability). A table column reads non-nullable only when `columnNeverNullOnRead` holds; the padded side of an outer join is nullable above the join; a filter narrows only what it proves. Row images built before NOT NULL is enforced type their columns by what was supplied, not by the declaration: DEFAULT expressions (`default-scope.ts`), generated columns (`generated-column-scope.ts`), the OR REPLACE default substitution (`buildNotNullDefaults`) and a view insert's envelope (`suppliedColumns` in `planner/mutation/decomposition.ts` and `multi-source.ts`). A CHECK or foreign-key expression keeps the declared type for the image the operation actually writes, because it reads that row only after NOT NULL has passed (`evaluateRowConstraints`) — but not for an image the operation has no row for: `NEW` on a DELETE (all NULL) and `OLD` on an INSERT are nullable whatever the column declares, so an insert-vs-delete guard spelled `new.<primary key> is null` stays a real runtime test ([Runtime § Mutation Operations](runtime.md#mutation-operations-always-present-oldnew-model)). A recursive CTE's columns take the nullability of both its cases, computed to a fixpoint (`buildRecursiveCTE`). A type that claims NOT NULL where a NULL can reach the expression now yields a wrong answer rather than only a missed optimization.

Plans are dropped when a table's verification state changes, so a plan folded on a verified NOT NULL never outlives that fact.

---
## 6. API & integration points

### 6.1 Execution entry point
- Implemented as a dedicated pre-optimization pass (Pass 0) in the pass framework. The pass:
  1. Runs bottom-up classification.
  2. Runs top-down propagation.
  3. Replaces foldable scalar subtrees with `LiteralNode` and relational subtrees with `TableLiteralNode`.

Builders do not perform folding themselves; they rely on the optimizer pass.

### 6.2 Functional safety defaults
- Functional is derived: `isFunctional(physical) = deterministic && readonly`.
- Side-effecting or non-deterministic scalar operators must set `readonly=false` or `deterministic=false` via their physical property computation so they are never folded.

---
## 7. Correctness & safety

| Hazard                         | Mitigation                                                       |
|--------------------------------|------------------------------------------------------------------|
| Side-effects (`random()`, `now()`, UDF with mutations) | Those nodes have `functional=false`; never folded. |
| Async evaluation (async UDFs) | Scheduler returns a Promise; the synchronous pass stores it in the `LiteralNode` and the emitter awaits it at runtime. Plan-time readers must treat such a literal as non-constant (see §4). |
| Column references before producer folded | Two-phase (bottom-up + top-down) ensures dependency sets resolved first. |

---
## 8. Extension ideas
* **Cost-based cut-off**: skip folding very large expression trees if projected gain is low.

---
## 9. Implementation TODO list
1. ~~Relational constant detection and replacement~~ — **Done.** Foldable relational subtrees replaced with `TableLiteralNode` via deferred materialization.
2. Cost-based cut-off heuristics for very large expression trees.
3. Optional PRAGMA to enable/disable constant folding for debugging.
4. Broader test coverage and golden plans for complex dependency scenarios.

---
### TL;DR
* functional = deterministic && readonly indicates fold-safety.
* Bottom-up builds dependency sets, top-down resolves them.
* Scalar constants → `LiteralNode`; relational constants → `TableLiteralNode` (deferred materialization).
* Evaluation uses the **existing runtime** through a mini-Scheduler.
* No environment-variable logic is needed in the folding path.
