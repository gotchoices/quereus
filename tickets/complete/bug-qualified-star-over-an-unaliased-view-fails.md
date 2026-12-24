description: Selecting all columns of a view or table function by writing its name before the star now works without an alias, and no longer picks up columns through the name of a table hidden inside the view.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/planner/building/select.ts                                  # buildFrom: view and functionSource branches
  - packages/quereus/src/planner/nodes/alias-node.ts                                 # estimatedRows getter; stripAliases
  - packages/quereus/src/planner/nodes/async-gather-node.ts                          # zipByKey output column names
  - packages/quereus/src/planner/rules/retrieve/rule-projection-pruning.ts
  - packages/quereus/src/planner/rules/parallel/rule-async-gather-zip-by-key.ts
  - packages/quereus/src/planner/rules/parallel/rule-async-gather-union-all.ts
  - packages/quereus/test/logic/08.1-view-edge-cases.sqllogic                        # section 7
  - packages/quereus/test/optimizer/parallel-async-gather-zip-by-key.spec.ts
  - packages/quereus/test/optimizer/parallel-async-gather.spec.ts
  - docs/sql-select.md
  - docs/optimizer-parallel.md
----
# `select v.* from v` for an unaliased view or table function

`t.*` matches on the relation name each attribute carries. `buildFrom` now always wraps a plain view or a table function in an `AliasNode` with the name it exposes: the alias, else the view or function name. Projection pruning, the two parallel gather rules and the row estimates see through that node.

## Review findings

**Checked.** The implement diff (`ticket(implement): bug-qualified-star-over-an-unaliased-view-fails`), and every optimizer and view-write site that tests a node's type. I also compared a build without the change against one with it: 61 read queries (rows and plan), about 20 schema, write and materialized-view statements with table contents after each write, and 12 queries over join, full-join and union views, some on simulated slow storage.

**Found and fixed here**

- *Regression:* on slow storage, a full join inside an unaliased `select *` view no longer became one concurrent merge, because `ruleAsyncGatherZipByKey` needed the join directly under the projection. It now looks through aliases, at the top and inside the join chain. Aliased views and derived tables gain the same rewrite.
- *Regression:* on slow storage, a union inside an unaliased view no longer merged into the enclosing union's single concurrent gather, leaving one gather nested in another. `ruleAsyncGatherUnionAll` now looks through aliases too. The handoff had not listed this one.
- *Older bug, exposed by the new test:* when the full-join rewrite replaced a projection, result columns were named after the first table's columns instead of the query's aliases (`coalesce(pk, qk) as k` came back as `pk`). Existing tests missed it because they aliased each key to its own name. `AsyncGatherNode` now takes the names from its attributes.
- *Duplication:* the three rules share one helper, `stripAliases`.
- *Stale docs:* `docs/optimizer-parallel.md` and the zip rule's comments said a full join the rule declines fails with an error. It runs as a nested loop; corrected.

**Tests.** Added two, one per gather rule; the full-join one also covers the column names. The implementer's tests were kept: section 7 covers distinct behaviours, and the changed plan-shape assertion still checks that the filter is pushed below the alias.

**Major findings / tickets filed.** None: everything found was small enough to fix here.

**Tripwires.** None added. `sourceAcceptsTruncation` checks for a direct `LimitOffsetNode`, but its own comment calls that guard redundant, and `max` over a view with a `limit` returned the same rows and plan in both builds. Projection pruning still stops at the lens key marker, as it did before.

**Not covered.** The comparison is a sample, so a rule that none of those queries triggers could still be hidden by an alias.

**Validation.** On the final code, all tests in every package, the `packages/quereus` build and lint, and the typecheck of every package pass. The full `yarn test:store` passed on the implementer's code, and its SQL logic tests passed again after the gather rules changed; neither was repeated after the last edit (`AsyncGatherNode` column names), which only runs for storage slower than the store's.
