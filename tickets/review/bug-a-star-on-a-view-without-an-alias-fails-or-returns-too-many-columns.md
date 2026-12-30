description: Selecting all columns of a view by its name failed or returned a hidden table's columns when the view had no alias. Most of that was already fixed; this finishes the remaining cases and keeps query plans simpler for views read without an alias.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/planner/building/select.ts   # view branch of `buildFrom`; `nameViewColumns`
  - packages/quereus/src/planner/nodes/project-node.ts   # `withRelationName`
  - packages/quereus/src/planner/nodes/alias-node.ts   # `buildType`
  - packages/quereus/src/planner/nodes/internal-recursive-cte-ref-node.ts   # `relationName`
  - packages/quereus/src/schema/derivation-stamp.ts   # history line of edition 2
  - packages/quereus/test/logic/08.1-view-edge-cases.sqllogic   # section 7
  - packages/quereus/test/logic/07.3.2-grouped-select-list-shape.sqllogic
  - packages/quereus/test/logic/13-cte.sqllogic
  - packages/quereus/test/logic/51-lens-foundation.sqllogic
  - packages/quereus/test/optimizer/plan-shape-decisions.spec.ts
  - packages/quereus/test/property-planner.spec.ts   # comments only
  - docs/optimizer-rules.md   # `ruleProjectionPruning`
repro: verified
----
# What was already there

`bug-qualified-star-over-an-unaliased-view-fails` (complete, landed after v6.4.0) had already fixed the three statements this ticket was filed for. It puts an `AliasNode` with the exposed name over every view and table function, and projection pruning and the parallel gather rules look through that node. This ticket builds on that; it does not replace it.

# What this changes

- **Repeated column names under an alias.** `create view gv as select gl.a, gr.a, count(*) … group by gl.a, gr.a` failed with `Symbol 'a' already exists in the same scope` when read. It used to need an alias on the view; the earlier fix made it fail without one too. A subquery with an alias failed the same way. `AliasNode.buildType` now numbers repeated names (`a`, `a:1`).
- **Qualified star over the recursive reference.** `select c.* from c` inside the recursive step of `c` failed. The reference's columns now carry the query's name.
- **No `ALIAS` when it is not needed.** For a view without an alias whose body ends in a projection, that projection is rebuilt with the view's name (`ProjectNode.withRelationName`). If all columns then carry the view's name, `nameViewColumns` adds no `AliasNode`. Any other body still gets one.

# Differences from the ticket

- The ticket expected a logical table over one same-named basis table to pass the rows through, with the name already in place. It does not: logical tables always declare column names, so their body always ends in a projection. They get no `ALIAS` through `withRelationName` instead.
- The table function keeps the `AliasNode` from the earlier fix; `TableFunctionCallNode` itself is unchanged.
- The existing plan assertion for a view that passes rows through ("filter below the `ALIAS`") already matched what this ticket wanted. Only its comment changed.
- The view tests went into `08.1-view-edge-cases.sqllogic`, section 7, beside the earlier ones, not `08-views.sqllogic`. The table function test was already there.

# Tests added

- `08.1`, section 7: the qualifier in another letter case with `order by 1`; a view over a view (only the outer name is visible); bodies ending in an aggregate, a `union`, `values`, `order by … limit`; a view with its own column names.
- `07.3.2`: a view with two group keys of one name, read as `*`, `gv.*`, `x.*`, and by the numbered name.
- `13-cte`: `c.*` in the recursive step.
- `51-lens-foundation`: `Car.*` over a logical table split across two basis tables.
- `plan-shape-decisions`: no `ALIAS` for a computed view or a same-named logical table read without an alias.

# Validation

`packages/quereus`: all tests (11707) and lint pass; the store-mode run (11700) passes. All other workspaces' tests pass, `tsc -b` builds, `docs:check` passes. The typecheck of every package passes.

# Known gaps

- No test was added for `limit 1` on a view that passes rows through. The memory table's plan is the same with and without the view apart from the `ALIAS`, but I did not check what limit the module receives.
- I did not measure a benefit from dropping the `ALIAS` over computed views. With the `query_test` module, `select n from c` over a computed view sends only the view's own projection to the module; the outer projection and limit stay local without an alias as well.
- `with inverse` writes have no new test. `withRelationName` keeps `authoredInverse`, and the existing write tests pass.

# For the release notes

There is no `.release-notes.pending.md` in the tree, so this is not recorded there yet:

- A statement that named a table hidden inside a view, such as `select tasks.* from all_tasks`, now fails with `Table 'tasks' not found in FROM clause for qualified SELECT *`. Write `all_tasks.*`.
- A saved view with such a body fails when it is read. A materialized view with one fails to load at the next open, and its stored rows are kept. (The materialized-view part comes from the original ticket; I did not run it.)
