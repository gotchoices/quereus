description: A storage plugin whose tables change on other machines now has a public way to say that a materialized view is behind its source tables, so that queries compute the answer from the sources until the view is refreshed.
architecture: docs/mv-ingestion.md
files:
  - packages/quereus/src/schema/derivation.ts                                     # BehindMark, isBehindSources, storedRowsMayDiffer
  - packages/quereus/src/core/database-materialized-views.ts                      # markMaterializedViewBehind, settleBehindMark, behindSourceOf, registration rule, announceBehind
  - packages/quereus/src/core/database.ts                                         # public method, sweep skip, committed-read gate, isMaintenanceLive
  - packages/quereus/src/core/database-transaction.ts                             # openTransactionId
  - packages/quereus/src/schema/change-events.ts                                  # materialized_view_behind
  - packages/quereus/src/core/statement.ts                                        # event mapping, _storedRowsOf
  - packages/quereus/src/core/database-assertions.ts
  - packages/quereus/src/planner/building/select.ts                               # buildMaintainedTableSource, buildStoredViewBody, renameViewColumns
  - packages/quereus/src/planner/planning-context.ts                              # storedRowsOf
  - packages/quereus/src/planner/analysis/query-rewrite-matcher.ts
  - packages/quereus/src/planner/rules/cache/rule-materialized-view-rewrite.ts
  - packages/quereus/src/schema/manager.ts                                        # isPlanningDerivationBody, getMaintainedTableOrFail
  - packages/quereus/src/schema/constraint-builder.ts
  - packages/quereus/src/runtime/emit/materialized-view.ts                        # refreshMaintainedTable
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts                # attachMaintainedDerivation, concludeBehindMark, assertDetachKeepsNotNullTrue
  - packages/quereus/src/planner/building/lens-auxiliary-access.ts                # review: an auxiliary view that is stale or behind is not routed through
  - packages/quereus/test/mv-behind.spec.ts
  - docs/mv-ingestion.md
  - docs/mv-schema-change.md
  - docs/invariants.md
  - docs/schema.md
  - docs/materialized-views.md
  - docs/mv-query-rewrite.md
  - docs/mv-constraints.md
  - docs/mv-backing-host.md
  - docs/usage.md
  - docs/lens-default-mapper.md
difficulty: hard
----
# A host can mark a materialized view behind its sources

Requested by Optimystic (its GitHub #58), whose tables are also written by other machines and which cannot always report the previous value of a changed row.

`Database.markMaterializedViewBehind(schemaName, name)` marks a materialized view and every materialized view that reads it as **behind**, and returns all of them. While a view is behind, a reference to it plans its body, the optimizer does not substitute it, source writes are not maintained into it, and `isMaintenanceLive` is false. A refresh ends the state. The call is synchronous, takes no lock and is not undone by a rollback. Behaviour and the host's obligations are in `docs/mv-ingestion.md` § Marking a view behind its sources.

## How it works

- **State.** `TableDerivation.behind` is a small object holding `mark`, an ever-increasing number. A derivation that replaces another on the same table keeps the same object.
- **Ending it.** Refresh and attach read `mark` before their first await and call `settleBehindMark` at the end. If the number changed, the view stays behind, the plan that registration installed is released and the staged derivation stamp is voided. If not, the mark is removed, and an undo action marks the view again if the transaction is rolled back. The undo finds the view by its mark object, so it survives a rename in the same transaction.
- **Registration.** `registerMaterializedView` builds the plan of a view that is behind but does not install it, unless the caller passes `backingRecomputed`.
- **Reads.** `buildMaintainedTableSource` in `select.ts` decides. Two exceptions read stored rows: planning a body in order to derive or maintain a view (`SchemaManager.isPlanningDerivationBody`, set only by the synchronous suppression), and the scans that judge a table's own stored rows (`Statement._storedRowsOf`).

## Where the build differs from the ticket

- **The rule "a view over one that is behind is behind too" runs in two places.** Registration applies it, except when the caller passes `backingRecomputed`; for those callers `settleBehindMark` applies it at the end. An attach therefore changes no marks until it has succeeded, and a failed attach needs no code to put them back.
- **One addition: `BehindMark.endedInTransaction`.** Clearing the mark re-plans readers onto the stored rows before the refresh commits. A mutex-free committed read (`readConcurrency: 'committed'`) compiled in that gap returned the old rows. `_isConcurrentReadEligible` now sends such a read down the serialized path while the transaction that ended the state is open. `TransactionManager.openTransactionId` was added for this.
- **`assertDetachKeepsNotNullTrue` no longer swaps in a copy of the catalog record.** `_storedRowsOf` does the same job.
- **`restorePrior` in the attach core now always releases the gate registration's plan.** Before, a failed re-attach over a *stale* view left the rejected body's plan installed. Found by reading, not reproduced, and it has no test of its own.
- The unaliased read of a view that is behind is wrapped in an `AliasNode`, so that `select v.* from v` keeps working.

## Tests

`packages/quereus/test/mv-behind.spec.ts`:

| test | verifies |
|---|---|
| answers direct reads, the exact body and a rollup… | all three return the foreign row, for fresh statements and ones prepared and run before the mark; `select v.*`; a name in another case |
| a refresh ends the state… | by plan: direct read and body scan the view again, for statements prepared while behind; a later write is maintained |
| a mark set while a refresh is reading the source… | the view stays behind, both when it was already behind and when it was not |
| a rolled-back refresh… | behind again and not stale |
| a mutex-free committed read… | the gap above; checked to fail with the gate disabled |
| covers the views that read the marked one… | cascade, returned list, refusal to refresh the upper view first, sweep |
| the sweep skips the readers… | a new mark during `refreshAllMaterializedViews` |
| a view created or re-attached over one that is behind… | it is behind and answers correctly |
| a failed re-attach leaves the mark as it was | both starting states |
| reports the staleness error…, and follows a source rename | dropped source column; renamed source column |
| a select being iterated when the mark arrives finishes | no error, original rows |
| a refresh whose rows break the view's own CHECK or foreign key… | the scan judges the stored rows, not the body |
| a watch on the view survives… | the mark fires nothing; `notifyExternalChange` on the source fires it |
| refuses a name that is not a materialized view | both messages |

Review added two tests to that file: a mark set while a write is being maintained, and a lens predicate over an auxiliary view that is behind.

## Known limits

- `committed.<view>` reads the stored rows even while the view is behind. Documented in `docs/mv-ingestion.md`.
- A view still being created cannot be marked. Documented there as the host's job.
- The store still trusts a view that was behind when the database closed: `store-reopen-refills-a-view-marked-behind`, in `implement/`.
- An undone attach leaves a derivation live over old rows when the view was not behind before: `bug-undone-attach-leaves-derivation-live-over-old-rows`.

## Review findings

**Fixed in this pass**

- **A mark could fail an unrelated write.** `flushDeferredMaintenance` compared its round count with the number of plans registered *at that moment*. A mark releases plans, so when a callback marked every view during the end-of-statement rebuild while a dependent view was still queued, the user's `insert` failed with an internal "dependency cycle" error. The limit is now taken when the flush starts. Reproduced first; the new test fails without the fix.
- **A lens query could still read the old rows.** The lens read path that routes a predicate through an advertised auxiliary structure builds its scan directly, without the behind check in `select.ts`. With a materialized view as the auxiliary, the query lost the foreign row after the mark. `lens-auxiliary-access.ts` now declines an auxiliary that is stale or behind, and the query is routed again after a refresh. Reproduced first; new test. The stale half uses the same check and has no test of its own. `docs/lens-default-mapper.md` and `docs/mv-ingestion.md` say so.
- **The no-await rule for `UNIQUE` through a view** was recorded only at the memory module's call. It is now also on `DatabaseInternal._lookupCoveringConflicts`, the contract every module calls through.

**Checked, nothing found**

- *By running, not kept as tests:* `rollback to savepoint` over a refresh of two stacked views; refresh with `foreign_keys` off (the view stays maintained); a foreign key, an assertion, a plain view and a subquery over a view that is behind; an update written through it; `UNIQUE` on the source while its covering view is behind.
- *By reading:* order of undo actions against the end of the transaction (no point where an old row set is unmarked); attach and refresh failure paths; every listener of schema-change events, including the store and memory modules, for the new event; the other places that build a table scan directly (write targets and the rewrite rule, which has its own check); the store's `UNIQUE` lookup, which awaits nothing between finding the view and using it.
- *Tests:* each existing test covers a separate behaviour; none cut.
- *Docs:* the changed sections match the code.

**New tickets:** none. The two defects were single sites and are fixed. **Tripwires:** none; nothing found was conditional on a later change.

**Validation:** all pass: the `quereus` suite (11,500 tests), every other package's test script, `yarn test:scripts`, the `quereus` lint, `yarn typecheck`, `yarn docs:check`. `yarn build` ran on the final source. Against the store module only the 18 logic files named "materialized" or "maintained" were run, not the full `yarn test:store`; `mv-behind.spec.ts` uses the memory module only.
