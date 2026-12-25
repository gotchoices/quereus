---
description: A program that asks to be told when a table changes stops hearing anything after statistics are collected for that table. The engine collects them by itself after a few hundred changed rows, so a screen that refreshes on changes goes stale without an error. Adding an index, a default or a tag has the same effect.
architecture: docs/change-scope.md
files:
  - packages/quereus/src/core/database-watchers.ts   # the schema listener (104-118), `invalidateForTable` (296-302)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts   # `isBodyIrrelevantTableChange` (2303) and the note above it (2237)
  - packages/quereus/src/runtime/emit/analyze.ts   # sends `table_modified` (151); no change
  - packages/quereus/src/runtime/emit/alter-table.ts   # the rename sends the new name (361-367); no change
  - packages/quereus/src/core/database.ts   # doc comment of `watch` (~3260)
  - packages/quereus/test/logic/change-scope.spec.ts   # `describe('Database.watch (integration)')` (167)
  - docs/change-scope.md   # § Schema-change invalidation (462)
  - docs/incremental-maintenance.md   # § Second consumer (543)
repro: read in the source at v6.4.0. Nothing was run.
severity: wrong-result
likelihood: common
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```js
await db.exec('create table tasks (id integer primary key, title text)');
await db.exec("insert into tasks values (1, 'a')");
const scope = db.prepare('select * from tasks').getChangeScope();
db.watch(scope, event => console.log('changed'));

await db.exec("update tasks set title = 'b' where id = 1");   // changed
await db.exec('analyze tasks');
await db.exec("update tasks set title = 'c' where id = 1");   // nothing, now and later
```

`analyze` is not needed. The engine refreshes statistics by itself once `auto_analyze_min_mutations` rows (500) have changed.

# Why

The listener in `WatcherManager` ends every subscription of a table on any `table_modified` event. `analyze` sends that event, because it registers a new schema object that holds the statistics. So do `create index`, `drop index`, a changed default, an added constraint and a changed tag. The only trace is one line in the log. The program that watches is not told.

`docs/change-scope.md` says that a subscription ends when the watched table is "altered". Nobody altered this one.

# Expected

A subscription ends when the change could make its scope wrong, and only then.

| Change of the watched table | Subscription |
|---|---|
| Statistics, a plain index, a tag, a default | stays |
| A check, foreign key or unique constraint added | stays |
| A check, foreign key or unique constraint dropped or replaced | ends, as today |
| A column added, dropped, renamed, or with another type, collation, `not null` or generated expression | ends, as today |
| Another primary key | ends, as today |
| The table renamed or dropped, its schema removed | ends |

# Direction

In the listener, keep the subscription when both hold for `event.oldObject` and `event.newObject`:

1. `isBodyIrrelevantTableChange(old, new)` is true. The materialized view manager asks the same question. It compares names, columns and the primary key.
2. Every object in the old `checkConstraints`, `foreignKeys` and `uniqueConstraints` is still in the new list, compared by identity. An added constraint passes. A replaced one does not, and the subscription ends as it does today.

**Why the first test is not enough.** `getChangeScope()` reads the plan after the structural rules, and these use constraints. For `select o.id, o.total from orders o join customers c on c.id = o.customer_id` with a foreign key on a `not null` column, the join is removed and the scope names only `orders`. When the foreign key is dropped, a deleted customer changes the result and the scope does not know `customers`. The view manager compiles its bodies again for this reason. A subscription holds only a scope and cannot do that, so it has to end. An added constraint can only make a scope smaller, so the old scope stays valid.

`isBodyIrrelevantTableChange` answers false when both objects are the same one. Keep that: the view manager sends such an event on purpose.

**A renamed table.** `alter table a rename to b` sends `objectName: 'b'` with the old schema in `oldObject`. The listener looks for subscriptions of `b`, finds none, and leaves the one on `a` alive. It then hears nothing, or it hears the changes of another table that is created as `a` later. End the subscriptions of `event.oldObject.name` as well when the names differ.

# Not covered

- **Telling the program that its subscription ended.** It needs a new part of the public API (a callback, or a state on `Subscription`). The log line stays.
- **More general events after statistics exist.** Once the row count is known, a commit that changes more than `deltaPerRowFallbackRatio` (0.5) of the rows is reported without exact keys. That is documented under § `hits` semantics and is correct, but such programs did not see it before.
- A constraint that removes a table from the scope completely: the subscription does not name that table, so a later change of its constraints does not end it. That is so today.

# Formats

Nothing stored or sent changes, and no query gives another result. `BUILTIN_SEMANTICS_EDITION` does not rise.

# Tests

In `change-scope.spec.ts`, under `Database.watch (integration)`. After each step, change a watched row and count the events.

- Fires after `analyze tasks` and after a bare `analyze`. Both fail today.
- Fires after an automatic refresh: change 600 rows, await `db._whenAutoAnalyzeIdle()`, assert that the table has statistics, change one row. Without that assertion the test could pass without a refresh.
- A watch on rows still reports the exact key after `analyze`, in a table large enough for the ratio above.
- Fires after `create index`, `drop index`, a changed default, a changed table tag, an added check.
- Does not fire after each of: a dropped foreign key, a dropped check, a column added, dropped, renamed and given another collation.
- After `alter table a rename to b` and `create table a …`, an insert into the new `a` does not fire. Fails today.

# Docs

`docs/change-scope.md` § Schema-change invalidation: replace "altered (any `table_modified`)" with the table above. The same in the doc comment of `Database.watch` and in `docs/incremental-maintenance.md`.
