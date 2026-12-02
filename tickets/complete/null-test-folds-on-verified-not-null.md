description: The optimizer now simplifies "is this column empty" tests to a constant when the column can never be empty, and drops "or false" / "and true" style padding, so a join written to also match empty keys runs as an ordinary key join whenever either key is known never to be empty. Several places that claimed a value could never be empty when it could were corrected first, since the simplification would otherwise give wrong answers there.
architecture: docs/optimizer-const.md
files:
  - packages/quereus/src/planner/analysis/scalar-simplify.ts (new: the rewrites)
  - packages/quereus/src/planner/analysis/const-pass.ts (applies them post-order in `replaceBorderNodes`)
  - packages/quereus/src/planner/nodes/project-node.ts, returning-node.ts (review: a rebuilt node keeps its unaliased column names)
  - packages/quereus/src/planner/building/with.ts, packages/quereus/src/planner/nodes/recursive-cte-node.ts (recursive CTE column nullability: both cases merged, to a fixpoint)
  - packages/quereus/src/planner/building/default-scope.ts, generated-column-scope.ts, constraint-builder.ts (`buildNotNullDefaults`) (pre-enforcement row images typed by what reaches them)
  - packages/quereus/src/planner/mutation/decomposition.ts, multi-source.ts (view-insert envelope `suppliedColumns` nullable; multi-source capture key columns nullable as read)
  - packages/quereus/src/planner/mutation/capture-correlation.ts (NOTE updated), packages/quereus/src/vtab/memory/module.ts and planner/building/view-mutation-builder.ts (tripwire NOTEs)
  - packages/quereus/test/logic/26.5-join-null-safe-key-fold.sqllogic (new), 86-scalar-cse.sqllogic (review: unaliased-duplicate naming case)
  - packages/quereus/test/optimizer/empty-relation.spec.ts, extended-constraint-pushdown.spec.ts, rule-inner-join-existence-recovery.spec.ts, rule-semijoin-existence-recovery.spec.ts (updated)
  - docs/optimizer-const.md (§ 5a), docs/optimizer.md (Pass 0), docs/types-inference.md
----
Split out of plan `constraint-trust-retire-module-wide-flags` (point 4); the key-correlation ticket `constraint-trust-key-correlation-reads-column-state` relies on it: a lens read body can always carry the NULL-safe key equality and the planner reduces it to a plain `=` when a key is verified NOT NULL at plan time.

## What was built

`planner/analysis/scalar-simplify.ts`, applied by constant folding (Pass 0) to every node as `replaceBorderNodes` rebuilds it, children first, so join conditions reach equi-pair extraction already simplified:

- `x is null` → false, `x is not null` → true, when `x`'s type is `nullable: false` and `x` contains no write.
- With a literal operand holding a non-NULL plan-time value (SQL truthiness via `isTruthy`; a pending-Promise literal or a NULL literal is left alone): `p and false` / `p or true` → the literal (only if `p` contains no write); `p and true` / `p or false` → `p` (only if `p` is BOOLEAN-typed, since AND/OR yield a boolean: `5 or false` is true, not 5).
- `Filter(x, true)` → `x`. Not in the ticket; added because `where a is not null` on a NOT NULL column otherwise left a per-row `Filter(true)` where the memory module used to absorb the predicate, which put a filter between the min/max boundary scan and its LIMIT (caught by `overclaiming-module.spec.ts`). It also removes `where 1 = 1`.
- (As implemented, a select-list or RETURNING item's own root was left unsimplified to keep its column name. Review replaced that guard with a root-cause fix; see *Review findings*.)

## Type fixes the fold required

The fold is exactly as sound as `nullable: false`. Each of these announced NOT NULL where a NULL can reach the expression; the fold turned each into a wrong answer, so each was fixed:

- **Recursive CTE** (found by probe): columns took the base case's type only. `with recursive r(n,p) as (select 1,1 union all select n+1, null from r …) select p is null` returned false for NULL rows. `RecursiveCTENode.buildAttributes` now merges both cases' nullability; `buildRecursiveCTE` rebuilds the recursive case with the widened self-reference type until nothing widens (common case: one build, as before).
- **DEFAULT `new.<col>`** (`default-scope.ts`): typed by declaration, but a default runs before NOT NULL is enforced; now takes the supplied value's nullability.
- **Generated columns** (`generated-column-scope.ts`): same, and the ALTER ADD COLUMN backfill reads stored rows that may be unverified; now takes the row attribute's nullability.
- **OR REPLACE default substitution** (`buildNotNullDefaults`): siblings may still hold their NULL; now nullable.
- **View-insert envelope** (`suppliedColumns` in decomposition and multi-source analyses): held user values before enforcement but typed by base declaration; an optional member's presence gate (`c is not null`) folded to true and inserted a NULL (failing test `lens-put-fanout.spec.ts` "per-row presence gate"). The lens row-local NOT NULL obligation (`c is not null`) evaluated at the envelope had the same exposure. Now nullable.
- **Multi-source capture key columns** (`multi-source.ts` ~2421): a non-preserved side's key is NULL on null-extended rows; now nullable as read. No `is null` reads it today; fixed for honesty.
- Kept declared: CHECK / FK / RETURNING NEW images and upsert `excluded.*` read the row only after NOT NULL passes (`evaluateRowConstraints`; probe: an upsert with a NULL into a NOT NULL column fails before DO UPDATE). Comment added at `constraint-builder.ts`.

## Measured plans (memory tables, 200 rows each; `a(k integer primary key, v)`, `b(k integer primary key, w)`)

| Query | Before | After |
|---|---|---|
| `a left join b on b.k = a.k` | LEFT MERGE JOIN | same |
| `… on b.k = a.k or (b.k is null and a.k is null)` | LEFT JOIN ON condition, CACHE over b scan (nested loop) | LEFT MERGE JOIN on key pair |
| same, inner join | INNER JOIN ON condition + CACHE | INNER MERGE JOIN |
| `… on b.k = a.k or false` | nested loop | LEFT MERGE JOIN |
| `… on b.k = a.k or (1 = 0 and a.k is null)` | nested loop | LEFT MERGE JOIN |
| one key nullable (`a(id pk, k integer null)`) | — | LEFT HASH JOIN, identical to the plain `=` plan |
| both keys nullable | nested loop with full disjunction | unchanged |
| `… left join b on b.k = a.k where b.k is null` (anti-join idiom) | FILTER over LEFT MERGE JOIN | unchanged (padded side typed nullable) |
| `select a.v from a where a.k is null` | EMPTY RESULT (access layer) | EMPTY RELATION (Pass 0) |

## Validation

- `yarn workspace @quereus/quereus test`: 11258 passing, 23 pending, 0 failing.
- `yarn workspace @quereus/quereus test:repr-strict` (checks every returned row against announced types, nullability included): 11268 passing, 0 failing.
- New sqllogic file also passes with `QUEREUS_TEST_STORE=true`. The full `yarn test:store` was not run.
- `yarn workspace @quereus/quereus lint`: clean.
- Scratch probes (not committed): 19 outer-join shapes (left/right/full, chained, correlated subqueries, CTE, group by/having) each compared against a twin where `x is null` was rewritten as `nullif(x, -987654) is null`, which the fold cannot touch: all identical. About 40 builtin expressions checked for "value is NULL but `is null` says false": none found.

## Tests

- **New** `test/logic/26.5-join-null-safe-key-fold.sqllogic`. Each case is checked on both plan and results:
  - Left and inner NULL-safe joins over verified keys: the plan's node types equal the plain-`=` plan's.
  - One nullable key: same plan as the plain `=`, and the NULL-keyed row stays unmatched.
  - Both keys nullable: the `OR … is null` disjunction survives in the plan, and the NULL keys match each other.
  - The anti-join idiom still returns the unmatched row.
  - A projected `k is null` keeps its column name.
  - Three type-soundness pins: the two-step recursive CTE, a DEFAULT reading a NULL-supplied NOT NULL sibling under OR REPLACE, and the same for a generated column.
- **Updated** (each pinned the old route to a result that still holds):
  - `empty-relation.spec.ts` and `extended-constraint-pushdown.spec.ts`: `is null` on a NOT NULL column now folds in Pass 0 to EMPTYRELATION instead of reaching the memory module's EMPTYRESULT arm. They still assert that nothing is read.
  - `rule-inner-join-existence-recovery.spec.ts` and `rule-semijoin-existence-recovery.spec.ts`: `where hasP is [not] null` over the never-NULL existence flag now folds before the recovery rule. `is not null` leaves the join LEFT and the unused flag pruned; `is null` folds the query to an empty relation. The result assertions are unchanged.

## Known gaps and things for the reviewer to push on

- The audit of "types claiming NOT NULL where NULL can reach" covered the scopes named above plus the probes. It is not exhaustive. A plugin TVF or UDF that declares a non-nullable result and returns NULL would now give a wrong `is null` answer. That is the plugin's contract, but strict mode checks it only at statement egress.
- A rewrite that produces a literal beneath `NOT`, `CASE`, a comparison, etc. is not re-folded, because border detection has already run. For example `not (k is null)` becomes `NOT false` and is evaluated at run time. This is harmless, but it is a missed simplification.
- `IS TRUE` / `IS FALSE`, `XOR`, and `isnull()`-style function spellings are not simplified (out of scope per the ticket).
- Dropping an operand (`p and false`, `x is null`) also drops any runtime error it would have raised, such as a cardinality error from a scalar subquery. This is documented in `droppable`. Mutating subtrees are never dropped.
- The memory module's IS NULL proof arm is now unreachable from SQL `col is null`. A NOTE at the site says so; it was kept as a defence.

## Tripwires recorded

- `vtab/memory/module.ts` IS NULL arm: NOTE (possibly dead; remove if nothing reaches it).
- `view-mutation-builder.ts` `__shared_key`: NOTE (announced NOT NULL, though a key default can yield NULL; type it nullable before anything tests it with `is null`).
- `capture-correlation.ts` `captureKeyEquality`: NOTE updated. The disjunction's cost now remains only where both operands read nullable.

## Review findings

Read the implement diff (`ticket(implement): null-test-folds-on-verified-not-null`) before the handoff, then probed the running code.

**Correctness of the rewrites.**
- Three-valued logic: checked `foldAgainstLiteral` against the runtime's `combineAnd` / `combineOr` / `isTruthy` (`runtime/emit/binary.ts`). The plan-time truthiness is the same function the runtime uses, and NULL literals are excluded. Sound.
- `p and true` → `p` only for BOOLEAN-typed `p`. Probed a `boolean` column holding true/false/1/0/NULL through `b or false`, `coalesce(b or false, 9)` and `typeof(...)`: the values match the unfolded form.
- Null-test soundness: ran about 70 expressions over NOT NULL operands, comparing `x` with `case when x is null …`. The expressions covered empty aggregates, scalar subqueries over empty or padded sides, `lag`/`lead`/framed window functions, `case` with no `else`, `/ 0`, `% 0`, `sqrt(-1)`, failed casts, `json_extract` misses, union/except subqueries and `json_each`. No mismatch. The `columnSchemaToScalarType` call sites that announce the declaration (insert/update NEW, CHECK, FK, RETURNING, `WriteCoercionNode`) all read the row after NOT NULL enforcement, or take the operand's nullability. Agrees with the implementer's audit.
- Recursive CTE fixpoint: termination is monotone through `mergeNullability`/`withNullability`, `setRecursiveCaseQuery` resets the attribute cache, and the three-column sqllogic case needs two widening rounds. Correct.
- Plans folded on a verified NOT NULL are dropped when verification changes, using the existing mechanism pinned by `constraint-verification.spec.ts`.

**Found and fixed (minor, inline).**
- **Column renaming by optimizer rewrites (pre-existing, made more visible by this ticket).** `ProjectNode` and `ReturningNode` re-derived an unaliased column's name from the rewritten expression on every rebuild. Their attributes kept the old name. Reachable before this ticket: `select upper(s), upper(s) from t` returned columns `$cse_46` and `$cse_46:1` (scalar CSE), and `select 1 + 1` returned a column named `2`. The implementer had worked around it for this fold only, by not simplifying a projection's root (`namesColumn` in `const-pass.ts`). Fixed at the root: both nodes now take an unaliased column's name from the predefined attributes they are rebuilt with (`project-node.ts`, `returning-node.ts`), and the `namesColumn` guard is removed. A projected `k is null` now folds and keeps its name. Pinned by a new unaliased-duplicate case in `86-scalar-cse.sqllogic` (all existing CSE cases used aliases, which hid the bug). `docs/optimizer-const.md` § 5a and the 26.5 test comment are updated to match.

**Tripwire recorded.**
- A literal produced beneath NOT/CASE/comparison (`not (k is null)` → `NOT false`) is not folded again. Parked as a `NOTE:` on `simplifyNode` in `scalar-simplify.ts`.
- The implementer's NOTEs at the memory module's IS NULL arm, `__shared_key` in `view-mutation-builder.ts`, and `captureKeyEquality` were reviewed and stand as written.

**Tests.** The implementer's new sqllogic file pins the plan-equality and soundness contracts with branching behind them; kept. The four updated specs now pin the empty-relation and LEFT-join outcomes rather than the old route; kept. Nothing was cut: no test restates the implementation or verifies a mock.

**Docs.** Read `docs/optimizer-const.md` § 5a, `docs/optimizer.md` Pass 0 and `docs/types-inference.md`. They are accurate, apart from the column-name paragraph, which was corrected as above.

**Not done / out of scope.** `IS TRUE` / `IS FALSE` / `XOR` simplification. A plugin UDF or TVF that declares a non-nullable result and returns NULL now gives a wrong `is null` answer. That is the plugin's contract and is checked only in strict mode; no ticket. The full `yarn test:store` was not run.

**Categories with nothing found.** Resource cleanup: no resources are acquired. Performance: `simplifyNode` costs an `instanceof` check per node, and the side-effect walk runs only on candidate nodes. Type safety: no `any` or casts were added. File size: `scalar-simplify.ts` is about 110 lines.

**Validation (after the review edits).** `yarn workspace @quereus/quereus test`: 11258 passing, 23 pending, 0 failing. `test:columns-strict`: 11258 passing, 0 failing. `lint`: clean.
