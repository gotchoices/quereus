description: A storage plugin whose tables change on other machines needs a public way to mark a materialized view as behind its source tables, so that no query answers from the view's stored rows until it is refreshed. Today the only such state is the internal schema-change `stale` flag, which a direct read of the view ignores.
architecture: docs/materialized-views.md
files:
  - packages/quereus/src/core/database.ts                         # markMaterializedViewStale is @internal (stripped from published types)
  - packages/quereus/src/core/database-materialized-views.ts       # MaterializedViewManager.markMaterializedViewStale
  - packages/quereus/src/planner/building/select.ts                # direct-reference stale guard re-plans the body, then serves stored rows
  - packages/quereus/src/planner/analysis/query-rewrite-matcher.ts # rewrite already declines a stale view
  - docs/mv-ingestion.md
  - docs/mv-schema-change.md
----

# A host can mark a materialized view behind its sources

Requested by Optimystic (its blocked ticket `a-materialized-view-can-be-kept-off-while-it-is-behind`, from Optimystic GitHub #58). Checked against Quereus v6.1.0 on 2026-12-09.

## Why

Optimystic stores tables that other machines also write. Quereus maintains a materialized view row by row only for its own statements' writes; when another machine's commit reaches this one, Optimystic cannot feed it through `ingestExternalRowChanges`, because its log entries do not reliably carry each changed row as it was before the change. So Optimystic rebuilds the view (`refresh materialized view`) after such a commit. Between the commit arriving and the rebuild committing, reads of the view, and queries the planner answers from it (its body, or a rollup of it), return rows that are behind.

For a view that is expensive to rebuild, or must never answer behind, Optimystic wants a second mode: mark the view behind the moment a foreign commit arrives, keep it out of every query, and leave the rebuild to the application. That needs a public Quereus call, and Quereus has none:

- `Database.markMaterializedViewStale` is `@internal`, and Quereus builds with `stripInternal`, so it is not in the published types.
- Its `stale` flag means a *structural* source change. The rewrite matcher declines a stale view and row-time maintenance detaches, which is what is wanted, but a direct reference only re-plans the body to check that it still compiles and then serves the stored rows (the `maintainedTable.derivation.stale` branch in `planner/building/select.ts`). So `select * from ChitTotal` would still answer behind.

## Proposed capability

A host or module may mark a materialized view **behind its sources**, through a public `Database.markMaterializedViewBehind(schemaName, name)`. While a view is behind:

- the query rewrite never substitutes it for its body or a rollup, as for `stale`;
- a direct reference does not read its stored rows: it is answered by planning the view's body against the sources, as a plain view would be (the "a materialized view is a faster view" reading `docs/mv-schema-change.md` already uses for rename propagation);
- row-time maintenance is detached, and cached plans that read the view's table are invalidated, as `markMaterializedViewStale` does;
- `refresh materialized view` and `refreshAllMaterializedViews` clear it and re-register maintenance;
- marking is idempotent and synchronous, takes no exec lock, and is safe to call from a module callback (it only sets state and emits the invalidation);
- it is distinct from schema-change `stale`: it never produces the "a source changed in an incompatible way" error, and a body that no longer plans reports that error exactly as it does today.

A schema event (a new `materialized_view_behind`, or the existing `materialized_view_modified`) announces the transition, so watchers of the view re-query.

## Alternatives considered

- **A direct reference refuses with a typed error** instead of planning the body. Simpler here, but every application query over the view then fails while a foreign commit is unrebuilt, which reads as an outage; answering through the body is slower but correct.
- **Publish `markMaterializedViewStale` as it is.** Leaves the direct-read gap above, so a direct read would still answer behind.
- **The host drops and recreates the view.** Loses the view's identity, its watchers and its dependents; not a host's call to make.

If nothing is done, Optimystic keeps rebuilding views after each burst of foreign commits, and a view answers behind for the length of a rebuild. Adding this later changes no stored data.

## Tests that matter

- A view marked behind: a direct `select` from it, and a query the rewrite would otherwise answer from it (its body, a rollup), both return rows written to the source after the mark, with no refresh.
- `refresh materialized view` clears the mark: the view answers from stored rows again and row-time maintenance resumes.
- Marking a view behind and then dropping a source column it uses: the direct read reports the existing staleness error, not a behind-specific one.
