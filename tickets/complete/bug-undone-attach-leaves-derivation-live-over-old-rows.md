description: When turning a table into a maintained one is undone (rolled back, or failed after the switch), the table is now marked out of date instead of silently disagreeing with its own definition, including when a schema migration fails and is taken back.
architecture: docs/materialized-views.md
files:
  - packages/quereus/src/core/database-materialized-views.ts            # markStaleIfUndone, finderAfterUndo, settleBehindMark
  - packages/quereus/src/core/database.ts                               # SchemaMigration, _markStaleIfUndone, _markMaterializedViewBehind
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts      # attachMaintainedDerivation registers the mark
  - packages/quereus/src/runtime/emit/materialized-view.ts              # refreshMaintainedTable
  - packages/quereus/src/runtime/emit/schema-declarative.ts             # throwFailedApply, remarkOutOfDateViews
  - packages/quereus/test/maintained-table-attach-detach.spec.ts
  - packages/quereus/test/maintained-table-refresh-revalidation.spec.ts
  - docs/materialized-views.md
  - docs/schema-undo-plan.md
repro: verified
----
# An undone attach marks the table stale

`alter table m set maintained as <body>`, and the fill behind `create table … maintained as`, switch the catalog record outside the transaction and stage the rows inside it. Undoing the transaction used to leave `m` maintained and not stale over its old rows. The attach now registers a transaction undo action (`MaterializedViewManager.markStaleIfUndone`, shared with refresh) that marks the table stale, and `refresh materialized view m` then fills it.

A failed `apply schema` that verifiably put the schema back is the exception. The earlier definition and its rows return together, so a view that was current stays maintained. A view that was out of date before the apply gets back the mark it had. A re-attach that had to commit its rows early leaves the view stale.

## Review findings

Checked: the implement diff; the whole attach function and its two failure paths; the undo layers in `TransactionManager` (rollback, savepoint, release, failed commit, early commit); the apply's unwind and verification; the plan order and undo table in the differ; how queries read a stale view and one behind its sources; both edited docs. Sixteen scenarios were run against the built engine, among them failed applies that drop, reshape, constrain or index the view, alter its source, or run inside an explicit transaction later committed or rolled back; a consumer view; and a UNIQUE constraint covered by a view whose attach was undone. All ended correctly except the two below.

**Fixed in this pass** (both serve old rows after a failed apply that was restored):
- **A view behind its sources came back stale.** Its rows lack source changes, and a stale view is read from its stored rows, while a behind view is read through its body. The handoff listed this as a known limit. `remarkOutOfDateViews` now puts back the mark each view had, stale or behind. This also stops a behind view that was re-attached without a detach from being marked stale for no reason.
- **A behind view refreshed earlier in the same transaction came back with no mark.** In `begin; refresh m; <failed apply that detaches m>; rollback`, the unwind's re-attach replaces the object that the refresh's undo action looks the view up by, so nothing was marked, and later source writes were maintained on top of the old rows. That undo action now falls back to the name, through the lookup `markStaleIfUndone` uses (`finderAfterUndo`).

**Tests:** two added for those defects, in *an attach undone by a failed apply schema*. The existing ones were kept: each covers a separate rule. The implementer reported disabling each rule in turn and seeing its test fail; that was not repeated.

**Docs:** `schema-undo-plan.md` updated for the restored marks. `materialized-views.md` and `mv-ingestion.md` are accurate as they stand.

**Tickets filed:** none. No major finding remained once the two defects were fixed.

**Tripwires:** none new. The `NOTE:` on `markStaleIfUndone`, listing three cases where a view is marked stale without needing it, was reviewed and still holds.

**Known and left alone:** if the body of a stale view no longer compiles, a failed apply still cannot re-attach it (`bug-apply-undo-cannot-reattach-stale-derivation`, in the backlog).

## Validation

- `yarn build` and the `@quereus/quereus` lint pass.
- `@quereus/quereus`: all 471 spec files pass, 470 of them in four parallel shards and `performance-sentinels.spec.ts` on its own.
- `@quereus/store` (2056), `@quereus/isolation` (489) and `@quereus/sync` (879) pass against the new build.
- Store-backed logic files `50` to `59` pass (41 tests). The rest of the store-backed run was not done.
