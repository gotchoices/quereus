description: Selecting all columns of a view or table function by writing its name before the star now works without an alias, and no longer picks up columns through the name of a table hidden inside the view.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/planner/building/select.ts                          # buildFrom: view and functionSource branches
  - packages/quereus/src/planner/nodes/alias-node.ts                         # new estimatedRows getter
  - packages/quereus/src/planner/rules/retrieve/rule-projection-pruning.ts   # now matches through AliasNode
  - packages/quereus/test/logic/08.1-view-edge-cases.sqllogic                # section 7
  - packages/quereus/test/optimizer/plan-shape-decisions.spec.ts             # one assertion changed
  - docs/sql-select.md                                                       # "Source names"
difficulty: easy
repro: verified
severity: wrong-result
likelihood: normal-use
----
# `select v.* from v` for an unaliased view or table function

`t.*` matches on `Attribute.relationName`. `buildFrom` now always wraps a plain view or a table function in an `AliasNode` carrying the name it exposes: the alias, else the view or function name. Previously it wrapped only when an alias was written, so `v.*` failed and a `select *` view leaked its inner table's name.

## Two consequences the ticket did not predict

`packages/quereus/test-runner.mjs` runs mocha with `--bail`, so the earlier trial's "1 failing" hid two more failures. Both were real optimizer losses that aliased sources already had, and both were fixed in the source rather than in the tests:

- **Projection pruning** matched only `Project` directly over `Project`, so the alias stopped it, and `rule-join-elimination` then kept a join the view no longer needed (`rule-join-elimination.spec.ts`, "eliminates the inner join inside a view…"). The rule now looks through any `AliasNode`s and rebuilds them above the pruned projection.
- **Row estimates**: `AliasNode` had no logical `estimatedRows` getter, so a constant `generate_series` folded to a table literal lost its row count (`tvf-physical-properties.spec.ts`). It now relays its source's count, as `SortNode` and `ProjectNode` do. Aliased tables and subqueries therefore also report logical estimates they did not before, which can influence plan choice.

## Tests

- `08.1-view-edge-cases.sqllogic` section 7: `w.*` alone, schema-qualified and in a join; `t.*` over a `select *` view is an error; `t.*` in that view joined with `t` returns `t`'s columns once; `generate_series.*`. Against the pre-fix build, the view-join-table case returned the columns twice (`id, v, id:1, v:1`), `t.*` over the view succeeded, and `w2.*` errored.
- `plan-shape-decisions.spec.ts`: the pushdown case used to assert that no `ALIAS` exists; it now asserts that `FILTER` is below `ALIAS`.
- No new test for the two optimizer changes: the existing specs named above failed without them.

## Validation

All of `packages/quereus` passes without `--bail`, as do all other packages' tests, the build, lint and typecheck.

## Where to look

- `yarn test:store` was not run.
- I searched the optimizer rules for other direct-child type checks that an alias could now hide. The remaining ones are `sourceAcceptsTruncation` in `rule-minmax-index-boundary.ts` (checks for a direct `LimitOffsetNode`; `min(v)` over views with a `limit` gave correct results with and without an alias) and `ruleAsyncGatherZipByKey` (needs `Project` directly over a full join; read only, not exercised through a `select *` view). The search was by grep, so a rule that peels nodes in some other way could have been missed.
- Lens views have an `AssertedKeysNode` between the alias and the projection, which projection pruning does not look through. That was so before this change.
