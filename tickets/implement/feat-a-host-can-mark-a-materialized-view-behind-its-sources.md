description: A storage plugin whose tables change on other machines needs a public way to say that a materialized view is behind its source tables, so that queries compute the answer from the sources until the view is refreshed.
prereq: prepared-query-follows-a-view-the-optimizer-chose
architecture: docs/mv-ingestion.md
files:
  - packages/quereus/src/schema/derivation.ts                                     # TableDerivation: the new `behind` field
  - packages/quereus/src/core/database-materialized-views.ts                      # mark, clear, cascade, registration rule, propagateBulkWriteChanges, validator rebuilds
  - packages/quereus/src/core/database.ts                                         # public markMaterializedViewBehind; sweep in refreshAllMaterializedViews; ExistingRowScanPlanning; isMaintenanceLive doc
  - packages/quereus/src/schema/change-events.ts                                  # materialized_view_behind event
  - packages/quereus/src/core/statement.ts                                        # map the event onto dependencies
  - packages/quereus/src/core/database-assertions.ts                              # bump schemaGeneration on the event
  - packages/quereus/src/planner/building/select.ts                               # direct reference (view branch ~L557, maintained-table branch ~L647)
  - packages/quereus/src/planner/planning-context.ts                              # storedRowsOf
  - packages/quereus/src/planner/analysis/query-rewrite-matcher.ts                # three `stale` gates (L373, L626, L923)
  - packages/quereus/src/planner/rules/cache/rule-materialized-view-rewrite.ts    # plannedMvBodyRoot stale gate
  - packages/quereus/src/schema/manager.ts                                        # withSuppressedMaterializedViewRewrite (sync and async forms)
  - packages/quereus/src/schema/constraint-builder.ts                             # existing-row scans that must read stored rows
  - packages/quereus/src/runtime/emit/materialized-view.ts                        # refreshMaintainedTable / rebuildAndPropagate / markStaleIfPresent
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts                # buildTableDerivation, attachMaintainedDerivation, assertDetachKeepsNotNullTrue, collectBodyRows
  - packages/quereus/test/external-change-watch.spec.ts                           # neighbouring host-seam tests
  - docs/mv-ingestion.md
  - docs/mv-schema-change.md
  - docs/invariants.md
  - docs/schema.md
  - docs/materialized-views.md
  - docs/usage.md
difficulty: hard
----

# A host can mark a materialized view behind its sources

Requested by Optimystic (its GitHub #58). Optimystic's tables are also written by other machines. When such a write arrives it cannot report the changed rows through `Database.ingestExternalRowChanges`, because it does not reliably know each row's previous value. It can only rebuild the view later. Until the rebuild, the view must not answer from its stored rows.

## Capability

```ts
/** Marks a materialized view, and every materialized view that reads it, as behind its sources. */
markMaterializedViewBehind(schemaName: string, name: string): Array<{ schemaName: string; name: string }>
```

While a view is **behind**:

- a direct reference is planned as the view's body over its sources, exactly as a plain view would be;
- the optimizer never substitutes the view for its body or a rollup;
- source writes are not maintained into it, and `Database.isMaintenanceLive` returns false;
- `refresh materialized view` and `refreshAllMaterializedViews` rebuild it and end the state.

The call is synchronous, takes no lock, runs no query and is not undone by a rollback. It may be made from a module callback at any time, including while a statement or a refresh of the same view is running. It returns **every** view that is now behind because of it (the named one plus its transitive readers), whether or not they were behind already, so the host can notify watchers of each. An unknown name, or a name that is not a materialized view, throws, using the wording `refresh materialized view` uses for the same mistake.

"Behind" is separate from `stale`. `stale` means a source changed *shape* and is set by the engine. A view may be both.

### Why this does not contradict the documented rejection of a second read-state flag

`docs/mv-schema-change.md` § Rejected alternatives turns down a `diverged` flag because row-time maintenance leaves nothing that can diverge. That holds for writes the engine performs. It does not hold for a write made by another machine that the host cannot describe row by row. The new state is set only by a host and never by the engine's own maintenance.

### Rejected

- **Refuse to read a view that is behind.** Every application query over the view would fail until the rebuild.
- **Publish `markMaterializedViewStale`.** A direct read of a stale view re-plans the body only to check that it compiles, then serves stored rows.
- **Reuse `stale` and make stale reads run the body.** It changes what every schema change does today, and loses the difference between "refresh will fix this" and "the definition may be broken".

## Design

### State

```ts
/** One per derivation; a derivation that replaces another on the same table keeps the same object. */
interface BehindMark { mark?: number }   // set ⇒ behind; the value is a per-manager, ever-increasing sequence number

interface TableDerivation { /* … */ readonly behind: BehindMark }   // runtime state, never serialized
```

Two properties matter:

- **The number.** A refresh notes the value when it starts and ends the state only if the value is unchanged. A plain boolean would lose a mark that arrives after the refresh has read the source, and the view would then answer behind with nothing left to correct it. Every call assigns a new number to the view and all its transitive readers, even those already behind.
- **The shared object.** Some code briefly replaces a table's catalog record with a copy whose derivation is a spread (`assertDetachKeepsNotNullTrue`; `scanDeclaredConstraintsOverContents` shares the derivation itself), and re-attaching a body builds a new derivation. Sharing the object means a mark that arrives during either is not lost.

### Marking (`MaterializedViewManager`)

Collect the view and its transitive readers through `derivation.sourceTables`. Set all marks first. Then, for each view that was not behind before: release its row-time plan, rebuild derived-row validators, and announce. State before events, so a listener that re-plans sees the final state. A view already behind gets only the new number.

Announce with a new event `{ type: 'materialized_view_behind', schemaName, objectName, behind: boolean, object }`, sent with `behind: true` on marking and `behind: false` when the state ends. Do **not** reuse the same-object `table_modified` that `emitBackingInvalidation` sends: this manager's own listener turns that into `stale` on every reader, and `WatcherManager` cancels subscriptions on it. Consumers:

- `Statement`: treat it as affecting `'table'` and `'view'` dependencies on the view. For `behind: false`, also match a dependency on any of the view's `sourceTables` (compare case-insensitively), so a query over the source that was compiled while the view was behind can use the view again.
- `AssertionEvaluator`: bump `schemaGeneration`, in both directions.
- `announcedRegisteredTable`: return `event.object`, so the registered-object check covers it.
- Derived-row validators: rebuild, in both directions, those whose `dependencyTables` include the view or one of its `sourceTables` (an optimized validator plan may read the view without naming it; see the prerequisite ticket's finding).

### Reading (`planner/building/select.ts`)

In the maintained-table branch, when the view is behind and this is not one of the two exceptions below, plan the body as the plain-view branch does. Extract the shared part of that branch (home-schema context, select/values dispatch, `rejectStoredBodyWrites`, column renaming, alias, scope) into a helper rather than copying it. Specifics:

- Record a `'table'` dependency on the view itself, which the ordinary path does inside `buildTableSource`. Without it nothing re-plans the statement when the view is refreshed, dropped or altered.
- Output names: when the view is not stale, rename positionally to the table's own column names, because the shape is known to match. When it is also stale, use the derivation's explicit `columns` if present, else the body's own names, as a plain view would.
- If the body does not plan, throw the existing "is stale; a source changed in an incompatible way — drop and recreate" error, with the same wrapping as today. Share that wrapping too.

**Exception 1: planning another view's body in order to maintain it.** The plan must bind to the stored table, or the reader's `sourceTables` would name the wrong tables. All such planning is synchronous and runs in the *synchronous* `withSuppressedMaterializedViewRewrite` (`deriveBackingShape`, the maintenance plan builders, `plannedMvBodyRoot`, the read-set analysis). Give that form a second depth counter, with a query such as `isPlanningDerivationBody()`. The **async** form must not set it: it stays set across awaits, and a mutex-free read (`readConcurrency: 'committed'`) compiled in that window would cache a plan over stored rows. As a result `collectBodyRows`, which uses the async form, reads through a source that is behind and gets correct rows.

**Exception 2: scans that judge a view's own stored rows.** These are the declared CHECK / foreign-key scans of refresh and attach (`scanDeclaredConstraintsOverContents`) and `storedColumnHoldsNull`. Add `storedRowsOf` (one qualified table name) to `ExistingRowScanPlanning`, carry it through `PlanningContext`, and set it on the scanning statement, following `_rowSourceOverrides`. It is per statement, so it cannot leak into concurrent compiles.

### Registration

One rule in `registerMaterializedView` covers rename, in-place recompile after a source change, and attach rollback: **while a view is behind, compile and gate the plan as usual but do not install it**, unless the caller passes `backingRecomputed`. The existing rename and recompile code then works unchanged on a view that is behind: its body and column names follow the rename, `stale` is handled as today, and maintenance stays off.

A second rule in the same place: if any table in the view's `sourceTables` is itself a view that is behind, mark this one behind. This covers a view created, attached or imported over one that is behind, and a mark that lands on a source partway through. Such a view answers correctly through its body.

### Refresh and attach

`refreshMaintainedTable` notes the mark before its first await. At the end, together with clearing `stale`:

- mark unchanged: remove it and announce `behind: false`;
- mark changed: leave the view behind, release the plan that registration installed, and do not stage a derivation stamp. The refresh itself still succeeds.

If the view was behind, register an undo action that marks it behind again, next to the existing one for `stale`; do both if it was both. The failure path must drop the installed plan for a behind view as it does for a stale one.

`refresh materialized view` on a view with a source that is still behind throws, naming that source and saying to refresh it first: its rows would be out of step with the source's stored rows, so it could not be maintained. `refreshAllMaterializedViews` already goes source-first (a behind view has no plan, so `sourceBasesFor` uses the recorded `sourceTables`). If a source is behind when a reader's turn comes, because a new mark arrived during the sweep, skip the reader, log it, and leave it out of the returned list. Do not fail the sweep.

`attachMaintainedDerivation` re-derives every row, so it follows the same note-and-compare rule, passes `backingRecomputed`, passes the prior derivation's `BehindMark` object to the new derivation, and registers the same undo. Rolling back a failed attach must leave the prior mark as it was.

`propagateBulkWriteChanges` throws an internal error when the view has no plan. A mark arriving between registration and propagation now makes that state legitimate: return quietly if the view is behind, and keep the error otherwise.

## Contract the host must follow (write this into the docs)

- Mark **after** the foreign rows are visible to a new read of the source and **before** telling watchers. Then call `notifyExternalChange` for the source table and for each returned view. The mark does not fire watches, and a watch on a view built on another view covers only its direct source.
- A refresh inside a transaction that is reading an older snapshot of the source computes from that snapshot. A host whose snapshots work this way must mark again when the transaction ends.
- The mark is not stored. A host whose sources can change while the database is closed marks after its schema is loaded. A host that stores derivation stamps voids the stamp of each returned view.
- A statement already running when the mark arrives finishes with the rows it started on.

## Edge cases & interactions

Tests go in one new spec, `test/mv-behind.spec.ts`. To imitate a foreign write, change the source without maintenance: `ingestExternalRowChanges` with `maintainMaterializedViews: false`, or a direct module write as `external-change-watch.spec.ts` does.

- **Direct read, exact body and rollup** all return the foreign row after the mark with no refresh, both for freshly prepared statements and for statements prepared and run **before** the mark. *Test.*
- **Refresh ends the state**: a direct read plans over the stored table again, a statement prepared while behind does too, and a later source write is maintained. *Test, asserting on the plan.*
- **Mark during a refresh**, after the source has been read: the refresh succeeds, the view is still behind and reads are correct. *Test; use a module or function hook to land the mark mid-refresh.*
- **Rolled-back refresh** (`begin; refresh; rollback`): behind again, not merely stale. *Test.*
- **View over a view**: marking the lower one makes both answer correctly; refreshing the upper first throws; the sweep recovers both; the returned list names both. *Test.*
- **Source column used by the body dropped while behind**: the existing staleness error. *Test.*
- **Source column renamed while behind**: the view still answers under its followed names and stays behind. *Test.*
- **Mark while a `select` from the view is being iterated**: the iteration finishes without error. A probe with the existing stale mark did. *Test.*
- **Mark during a multi-row write to the source**: `maintainRowTime` and `flushDeferredMaintenance` already skip a missing plan. *Inspection.*
- **UNIQUE enforced through a view**: `lookupCoveringConflicts` returns "no conflict" when the plan is missing, so a mark between finding the covering view and calling it would admit a duplicate. In `store-table-constraints.ts` there is no await between the two; confirm the same for `vtab/memory/layer/manager.ts` and leave a comment there. *Inspection.*
- **A declared CHECK or foreign key on the view, refreshed while behind**: the scan judges the pending stored rows, not the body. *Test with a violating row: refresh fails and the view is still behind.*
- **Writing through a view that is behind** (`update` / `delete`, with `returning`) uses the body as for any view. *Inspection.*
- **Detach (`drop maintained`) while behind** freezes the stored rows, as it does for a stale view; state it in the docs. *Inspection.*
- **Coarsened keys**: a view whose key merges source rows stores fewer rows than its body yields, so it may return more rows while behind. State it in the docs. *Inspection.*
- **Repeated marks** on a view already behind send no event and drop no plan. *Inspection.*
- **Watch on the view** survives the mark and fires on `notifyExternalChange` of the source. *Test.*

## Documentation

- `docs/mv-ingestion.md`: a new section, "Marking a view behind its sources", with the capability, the host contract above, and when to use it instead of the ingestion seam.
- `docs/mv-schema-change.md`: replace "`stale` is the **only** MV read-state flag" with a statement of the two states and who sets each, and narrow the `diverged` rejection as explained above. Also correct § A source's verification change, which says a stale view is "read by re-planning its body, so answers stay correct" (and repeats "Answers stay correct, as above"). The code plans the body only to validate it and then reads the stored snapshot.
- `docs/invariants.md` MV-022: replace "`stale` is the only read-state flag" with text saying that a host-set *behind* mark, unlike `stale`, reads through the body. The file is at 11,997 of 12,000 words and an entry may have at most 120, so make the edit word-neutral by tightening MV-022 itself. Do not rename the heading; other docs link to it.
- `docs/schema.md`: a row for the new event, and add it to the registered-object list.
- `docs/materialized-views.md` is near the size cap: only add `behind` to the list of runtime fields.
- `docs/usage.md`: mention the call beside `notifyExternalChange`.

## TODO

Phase 1: state and marking
- Add `BehindMark`, the event and the manager's mark/clear functions with the cascade; add the public `Database` method.
- Add the registration rules, the listener mappings and the validator rebuilds.

Phase 2: reading
- Extract the shared view-body helper in `select.ts` and add the behind branch.
- Add the synchronous planning counter and `storedRowsOf`.
- Make the rewrite matcher and `plannedMvBodyRoot` decline a view that is behind. Put "stale or behind" in one predicate in `schema/derivation.ts`, and go through every remaining `.stale` read in `packages/quereus/src` to decide which meaning it needs. `snapshotStaleMaterializedViews` and `column-rename-cascade.ts` keep plain `stale`, because of the registration rule.

Phase 3: refresh and attach
- Add note-and-compare, the undo action, the refusal, the sweep skip and the tolerant propagation.

Phase 4
- Write the tests and docs above.
- `yarn workspace @quereus/quereus run lint`, `yarn build`, `yarn test`, `yarn docs:check`.
