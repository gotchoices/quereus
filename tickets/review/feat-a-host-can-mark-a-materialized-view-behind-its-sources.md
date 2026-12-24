description: A storage plugin whose tables change on other machines now has a public way to say that a materialized view is behind its source tables, so that queries compute the answer from the sources until the view is refreshed.
prereq: prepared-query-follows-a-view-the-optimizer-chose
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

All pass: the test script of every package (the `quereus` suite was run as four parallel shards rather than through `yarn test`), `yarn test:scripts`, `yarn typecheck`, the `quereus` lint, `yarn build` and `yarn docs:check`. After that `yarn build` the only source change was a comment, compiled with `tsc -b`.

## Known gaps and places to look

- **Checked by reading only:** a mark during a multi-row source write; UNIQUE enforced through a view (no await between finding the view and the lookup, in the memory and the store module; a comment records it in the memory module); repeated marks sending no second event; detach while behind; a view with a coarsened key.
- **Tried by hand, no test:** `update` and `delete … returning` through a view that is behind, a rename while behind, and a refresh plus rename in one rolled-back transaction.
- **`yarn test:store` was not run in full.** Of the logic tests, those with "materialized" or "maintained" in their name were run against the store module (18 pass). `mv-behind.spec.ts` uses the memory module only.
- **The store still trusts a view that was behind when the database closed.** `store-reopen-refills-a-view-marked-behind`, already in `implement/`, covers it.
- **`committed.<view>` reads the stored rows** even while the view is behind. Documented, not changed.
- **A view still being created cannot be marked**, because it is not in the catalog until its rows are written. Documented as the host's job.
- **An undone attach** still leaves a derivation that is live over the old rows when the view was not behind before. That is the open ticket `bug-undone-attach-leaves-derivation-live-over-old-rows`; the undo added here covers only the behind mark.
- Found on the way and filed: `tickets/fix/bug-qualified-star-over-an-unaliased-view-fails.md`.
