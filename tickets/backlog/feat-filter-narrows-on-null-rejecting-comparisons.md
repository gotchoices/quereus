description: After a filter like `where x is not null` marks `x` as never empty, other conditions that can never be true for an empty value (`x = 5`, `x > 0`, `x in (…)`, an inner-join match on `x`) should do the same. That needs one extra step first, because the optimizer often turns those conditions into an index lookup and the "never empty" fact is then lost from the result type.
prereq: filter-narrows-is-not-null-column-type
architecture: docs/types-inference.md
files:
  - packages/quereus/src/planner/analysis/null-rejection.ts  # created by the prereq: extend nonNullAttributeOf
  - packages/quereus/src/vtab/best-access-plan.ts  # NULL_EXCLUDING_OPS — keep the two vocabularies aligned
  - packages/quereus/src/core/statement.ts  # compile(): rawPlan vs optimized plan; getColumnDefs / columnDefCache
  - packages/quereus/src/core/database.ts  # _getPlanWithDependencies (builds, then optimizes)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts  # deriveBackingShapeUnguarded reads the optimized root's type
  - packages/quereus/src/schema/lens-prover.ts  # planBody / checkTypeAndNullability read the optimized root's type
  - packages/quereus/src/planner/nodes/join-utils.ts  # buildJoinAttributes / buildJoinRelationType — inner-join equality arm
tradeoffs: The maintained-table shape check is exact in both directions, so every extra narrowing shape makes some existing `null` declaration over a `where x = …` or `where x > …` body fail at create and at reload, and no consumer needs these shapes today.
----
# Narrow column types on every null-rejecting comparison, and keep the narrowing through access-path selection

Split from `filter-narrows-is-not-null-column-type` (planned 2026-12-01). The requester (Lamina's board, `per-constraint-trust-state-replaces-grandfathering-flags`, Part 1) called these shapes welcome and not needed first.

## What is wanted

`nonNullAttributesUnder` (the prereq's recognizer) also accepts, as top-level conjuncts with a bare column operand: the comparisons `=`, `==`, `<>`, `!=`, `<`, `<=`, `>`, `>=` (a NULL operand makes each of them NULL, never TRUE); `in (…)` with a list or a subquery (NULL is never TRUE in either; `not in` is excluded, since `null not in ()` is TRUE); `between` (not `not between`); `like` / `glob`. An inner join's ON equality conjuncts narrow both columns in the join output (not an outer join's: its padded rows carry NULL). Keep `NULL_EXCLUDING_OPS` and this list saying the same thing, each citing the other.

## The step that has to come first: announce types independently of the access path

Measured 2026-12-01 with equality narrowing patched in memory: `create index Src_v on Src(v); select s.v from Src s where s.v = 3` plans as an `IndexSeek` with no `FilterNode` left, and the announced type reverts to nullable, while the built (pre-optimization) plan's root type says not null. A seek consumes the conjunct, so the Filter that carried the narrowing is gone. If this ships without a fix, whether a maintained table attaches depends on which indexes exist and which access path the optimizer picks, and adding an index can make a persisted declaration fail at reload.

Proposed rule, to settle when this is planned: a statement's announced column type is the optimized root's type with `nullable` set to false wherever the built root's type says not null. Both plans produce the same rows and each type is sound for its own plan, so the meet is sound; logical type, collation and names stay the optimized plan's, so nothing announced today changes except by narrowing. Apply it in one helper (for example `announcedRelationType(built, optimized)` in `planner/type-utils.ts`) used by `Statement.compile` (capture the announced defs from `rawPlan` and the optimized plan; `getColumnDefs` and the `QUEREUS_REPR_STRICT` egress check read them), by `_getPlanWithDependencies` (return the announced type beside the plan; `deriveBackingShapeUnguarded` takes its columns from it), and by the lens prover's nullability check. A differing column count between the two plans is an internal error. `tickets/backlog/feat-store-claim-is-not-null-seek-bound` makes this necessary for `is not null` too: once the store consumes `IS NOT NULL` as a seek bound, the prereq's narrowing has the same hole (the prereq leaves a `NOTE:` at `reattachUnconsumedConstraints` saying so).

## Related

- `tickets/backlog/feat-outer-join-to-inner-on-null-rejecting-filter` needs the same "which conjuncts reject NULL" definition; it should consume `planner/analysis/null-rejection.ts` rather than define its own.
- `tickets/backlog/debt-mv-shape-analysis-blind-to-pushed-predicates` is the same kind of problem (an analysis that depends on where the optimizer put a predicate) for maintenance-strategy selection; the announced-type rule above does not fix it.

## Testing expectation

Each new shape needs a data set where a NULL row exists, so a wrong narrowing fails `yarn test:repr-strict` at statement egress rather than passing by luck. The access-path step needs one case where a seek consumes the narrowing conjunct (the `where s.v = 3` shape over an index) and a maintained table over it still attaches.
