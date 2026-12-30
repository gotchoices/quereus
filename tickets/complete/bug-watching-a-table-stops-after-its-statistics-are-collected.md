---
description: A program that asks to be told when a table changes used to stop hearing anything after statistics were collected for that table, or after an index, default or tag was added. It now keeps hearing until a change to the table could make its watch wrong.
architecture: docs/change-scope.md#schema-change-invalidation
files:
  - packages/quereus/src/core/database-watchers.ts   # the schema listener; `scopesSurviveTableChange`, `retainsEvery`, `baseKey` at the end of the file
  - packages/quereus/src/schema/change-events.ts   # `TableModifiedEvent.derivedNotNullLost` (review)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts   # `announceVerificationChange` sets it (review)
  - packages/quereus/src/core/database.ts   # doc comment of `watch`
  - packages/quereus/test/logic/change-scope.spec.ts   # `describe('schema changes of the watched table')`
  - docs/change-scope.md   # § Schema-change invalidation
  - docs/incremental-maintenance.md   # § Second consumer
repro: verified
severity: wrong-result
likelihood: common
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What changed

The listener in `WatcherManager` ended every subscription of a table on any `table_modified` event. It now keeps the subscription when all of these hold between the event's old and new table record (`scopesSurviveTableChange`):

- `isBodyIrrelevantTableChange` is true: same name, columns and primary key. It is still false when both records are the same object, so the materialized view manager's deliberate same-object event still ends subscriptions.
- Every old check, foreign key and unique constraint is still in the new list, compared by object identity.
- No column went from "never null on read" to "may be null" (`columnNeverNullOnRead`). **This is not in the original ticket.** `SchemaManager.setConstraintVerification` can mark a `not null` as not known to hold; `isBodyIrrelevantTableChange` compares only the declaration and does not see it. The optimizer uses that fact, so losing it is treated like losing a constraint.

A renamed table is announced under its new name, so the listener now also ends the subscriptions held under `event.oldObject`'s name.

# Contract

The table in `docs/change-scope.md` § Schema-change invalidation is the contract. Two consequences of comparing by identity: renaming or retagging a constraint, or marking a check or foreign key unverified, replaces its object and ends the subscription, as before. Renaming a table also ends the subscriptions of other tables whose foreign keys refer to it, as before, because those foreign key objects are rewritten.

# Tests added (`change-scope.spec.ts`)

- *keeps firing after …* (7 cases): `analyze tasks`, bare `analyze`, `create index`, `drop index`, a changed default, a table tag, an added check.
- *ends after …* (6 cases): a dropped foreign key, a dropped check, a column added, dropped, renamed, recollated. Each first asserts that the watch fires before the change.
- *ends when a NOT NULL is no longer known to hold*: the added condition above.
- *keeps firing after an automatic statistics refresh*: 600 inserted rows, and asserts that the statistics exist.
- *a rows watch still reports the exact key after analyze*: exact `hits`, and no event for another row.
- *ends when the table is renamed, and stays silent for a new table of the old name*.

With the old listener logic put back temporarily, the ten cases that describe new behaviour failed (seven *keeps firing*, automatic refresh, exact key, rename).

# Validation (implement stage)

`packages/quereus`: `logic.spec.ts` 419 passing, all other specs 11321 passing and 23 pending, lint clean. `tsc -b tsconfig.build.json` and the test scripts of all other workspaces pass. The three bundled apps were not built, and `yarn test:store` was not run.

# Limits

- No test covers a dropped unique constraint or index, or a changed primary key. By reading, the first two go through the same `retainsEvery` check as the tested foreign key and check, and the key comparison is `isBodyIrrelevantTableChange`'s.
- A third-party module whose `alterTable` rebuilds every constraint object ends the subscription on such a change. That is the old behaviour and is documented.
- The program is not told that its subscription ended; only a log line is written. Out of scope, needs new public API.

## Review findings

Checked: the implement diff, every place in the engine that announces `table_modified`, what `isBodyIrrelevantTableChange` and `columnNeverNullOnRead` compare, the materialized view recompile path, the store's use of a shared derivation, the tests, and `docs/change-scope.md`, `docs/incremental-maintenance.md`, `docs/schema.md`.

- **Fixed: the handoff's first known gap was a real regression.** `select id from outer_mv where customer_id is not null or exists (select 1 from customers)`, over a materialized view over another one, omits `customers` while the `not null` is verified. When the base column became unverified, the inner view's event showed no difference between its two records (they share one updated derivation), so the watch stayed and missed `customers`. Reproduced. The old record cannot be given a copy of the derivation, because the store reads a different derivation as a newly attached body. The event now carries `derivedNotNullLost`, set only when a column becomes unverified, and the listener ends the subscription on it. One test added, `docs/schema.md` and `docs/change-scope.md` updated.
- **Filed: `bug-a-watch-ignores-a-redefined-view` (backlog).** A scope does not record the views its query read through, so redefining a plain or materialized view leaves the watch on the old tables. Reproduced for both; older than this ticket. The already documented limit about a table removed by its own constraint has the same cause and is an arm of that ticket. `docs/change-scope.md` now states the limit.
- **Rename:** ending the subscriptions of both the new and the old name is correct; the second call finds nothing on any other change.
- **Tests:** kept as written. The table-driven cases each cover a different source of the event; none restates the implementation or mocks anything.
- **Tripwires:** none. The comparison runs only on schema changes, over one table's columns and constraints.
- **Source hygiene, error handling, cleanup:** nothing found. The new functions are small, and disposal still goes through the one existing path.

Validation after the review changes: `packages/quereus` full test run 11741 passing, 23 pending, 0 failing; lint clean; `tsc -b tsconfig.build.json` clean. Not run: `yarn test:store`, the other workspaces' tests, and the three bundled apps.
