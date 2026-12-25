description: When turning a table into a maintained one is undone (rolled back, or failed after the switch), the table is now marked out of date instead of silently disagreeing with its own definition; check the fix, including how it behaves when a schema migration fails and is taken back.
architecture: docs/materialized-views.md
files:
  - packages/quereus/src/core/database-materialized-views.ts            # markStaleIfUndone, findByBehindMark
  - packages/quereus/src/core/database.ts                               # SchemaMigration, _setSchemaMigration / _getSchemaMigration, _markStaleIfUndone
  - packages/quereus/src/core/database-materialized-views-plans.ts      # manager context: _getSchemaMigration
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts      # attachMaintainedDerivation registers the mark
  - packages/quereus/src/runtime/emit/materialized-view.ts              # refreshMaintainedTable; markStaleIfPresent removed
  - packages/quereus/src/runtime/emit/schema-declarative.ts             # throwFailedApply, remarkOutOfDateViews, RestoreContext
  - packages/quereus/test/maintained-table-attach-detach.spec.ts
  - packages/quereus/test/maintained-table-refresh-revalidation.spec.ts
  - docs/materialized-views.md
  - docs/schema-undo-plan.md
difficulty: medium
repro: verified
----
# An undone attach marks the table stale

`alter table m set maintained as <body>`, and the fill behind `create table … maintained as`, switch the catalog record outside the transaction and stage the rows inside it. Undoing the transaction used to leave `m` maintained, not stale, over its old rows. It now ends stale, and `refresh materialized view m` fills it.

## What was built

`MaterializedViewManager.markStaleIfUndone` registers a transaction undo action that marks the table stale. The attach calls it between the reconcile and `linkAndPropagateAttach`, while its savepoint is open, so a failure in the cascade runs it too. Refresh calls the same method, and `markStaleIfPresent` is gone. The action finds the table by the identity of `derivation.behind`, which a rename keeps, then by the name noted at registration.

## Where this differs from the implement ticket

The ticket exempted every attach made while `apply schema` unwinds (`_isSchemaUnwinding()`), on the grounds that the restored view is current. Running that version showed two cases where the rule gives the wrong result:

- **A current view was left stale.** The apply gives `m` a new body, a later step fails, and the unwind re-attaches the old body. The forward attach's mark still ran on rollback, so a cleanly restored view stopped being maintained. Before this ticket it stayed live, so this would have been a regression.
- **A stale view was left live over old rows.** The apply detaches a stale `m`, a later step fails, and the unwind re-attaches it with fresh rows that the rollback then takes back. Nothing marked it, and later source writes were maintained on top of the old rows. This is an existing defect of the same kind as this ticket's.

What was built instead: the running migration is an object (`SchemaMigration`, replacing the boolean behind `_setSchemaMigrating`, now `_setSchemaMigration`). When the restore is verified, `throwFailedApply` sets `restored` on it, and marks registered during that migration then do nothing. It also marks again the views that were stale or behind before the apply (`remarkOutOfDateViews`). An attach that committed its rows early (a reshape with data-validating steps) keeps its mark, because those rows stay in place. If the restore is not verified, every mark stands.

## Tests added

`maintained-table-attach-detach.spec.ts`, *an undone attach leaves the table stale* (each asserts old rows, stale, then correct after a refresh):
- explicit rollback
- rollback to a savepoint
- rollback after a rename: lookup by `behind`
- a consumer's CHECK failing during the cascade
- an assertion rejecting the commit

Same file, *an attach undone by a failed apply schema*:
- a current view is still maintained: the `restored` exemption
- a stale view is stale again: `remarkOutOfDateViews`
- a view whose new rows committed early is stale: the `rowsCommitted` exception
- a table attached earlier in the transaction is still marked by a later rollback: the fallback to the name

`maintained-table-refresh-revalidation.spec.ts`: refresh, rename, rollback.

Each rule was disabled in turn, and each time the test written for it failed.

## Validation

- `@quereus/quereus`: all spec files pass, run as parallel shards, with `performance-sentinels.spec.ts` run on its own. Lint passes, including the type check of the tests.
- `yarn build` passes. `@quereus/store` (2056), `@quereus/isolation` (489) and `@quereus/sync` (879) pass against the new build.
- Store-backed logic files `50` to `59` pass (41 files). The rest of the store-backed run was not done.
- The rollback of `create table … maintained as` was checked by hand against the build: stale and empty, then correct after a refresh. It has no test of its own because it uses the same attach.

## Worth a look

- **Behind views and a failed apply.** A view that was only behind its sources (a mark set by a host) comes back stale after a failed apply. If the apply detached it, the behind mark itself is lost. A stale view is read from its stored rows, while a behind view is read through its body, so until a refresh such a view shows its old rows. Checked by hand, not covered by a test.
- **Marking more than needed.** The `NOTE:` on `markStaleIfUndone` lists three cases where a view is marked stale without needing it. The third is new: the fallback to the name can reach a different view that has since taken that name.
- `bug-uncommitted-attach-is-adopted-with-old-rows` depends on this and can rely on the stale flag after a rollback. After a failed apply that was restored, a view that was current is deliberately not marked.
