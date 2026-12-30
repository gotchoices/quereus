---
description: A program that asks to be told when a table changes used to stop hearing anything after statistics were collected for that table, or after an index, default or tag was added. It now keeps hearing until a change to the table could make its watch wrong.
architecture: docs/change-scope.md#schema-change-invalidation
files:
  - packages/quereus/src/core/database-watchers.ts   # the schema listener; `scopesSurviveTableChange`, `retainsEvery`, `baseKey` at the end of the file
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

# Behaviour to check

The table in `docs/change-scope.md` § Schema-change invalidation is the contract. Two consequences of comparing by identity: renaming or retagging a constraint, or marking a check or foreign key unverified, replaces its object and ends the subscription, as before. Renaming a table also ends the subscriptions of other tables whose foreign keys refer to it, as before, because those foreign key objects are rewritten.

# Tests added (`change-scope.spec.ts`)

- *keeps firing after …* (7 cases): `analyze tasks`, bare `analyze`, `create index`, `drop index`, a changed default, a table tag, an added check.
- *ends after …* (6 cases): a dropped foreign key, a dropped check, a column added, dropped, renamed, recollated. Each first asserts that the watch fires before the change.
- *ends when a NOT NULL is no longer known to hold*: the added condition above.
- *keeps firing after an automatic statistics refresh*: 600 inserted rows, and asserts that the statistics exist.
- *a rows watch still reports the exact key after analyze*: exact `hits`, and no event for another row.
- *ends when the table is renamed, and stays silent for a new table of the old name*.

With the old listener logic put back temporarily, the ten cases that describe new behaviour failed (seven *keeps firing*, automatic refresh, exact key, rename).

# Validation

`packages/quereus`: `logic.spec.ts` 419 passing, all other specs 11321 passing and 23 pending, lint clean. `tsc -b tsconfig.build.json` and the test scripts of all other workspaces pass. The three bundled apps were not built, and `yarn test:store` was not run.

# Known gaps

- For a maintained table (a materialized view), the engine announces a changed `not null` verification with old and new records that share one derivation object, already updated (`reregisterMaintainedRecord`). The third condition therefore sees no difference and the subscription stays. Before this change it ended. Read from the source, not reproduced. A scope names a maintained table only when it was built by hand or comes from a view over another view. I did not find a query whose scope becomes wrong this way, and did not prove there is none.
- No test covers a dropped or added unique constraint, a dropped unique index, or a changed primary key. The first three go through the same `retainsEvery` check as the tested foreign key and check.
- The memory module is the only one the new tests run on. The store module's `alterTable` appears, from reading its check-constraint code, to keep the objects of untouched constraints; a third-party module that rebuilds them ends the subscription on such a change, which is the old behaviour and is documented.

Out of scope, as in the original ticket: telling the program that its subscription ended (needs new public API; the log line stays), and a later constraint change on a table that the optimizer had already removed from the scope.
