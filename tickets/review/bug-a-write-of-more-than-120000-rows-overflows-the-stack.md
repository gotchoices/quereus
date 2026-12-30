---
description: One statement or transaction that wrote more than about 120,000 rows failed with "Maximum call stack size exceeded" when the table had a foreign key or someone listened to changes, and the failure could let a row that breaks a foreign key be stored. Both are fixed; this is the review of that work.
architecture: docs/runtime.md
files:
  - packages/quereus/src/util/append-all.ts   # new helper
  - packages/quereus/src/core/database-transaction.ts   # `mergeLayerInto`, `removeRecordsOf`, `releaseSavepoint`, `releaseSavepointLayer`
  - packages/quereus/src/core/database.ts   # `_releaseSavepointBroadcast`
  - packages/quereus/src/core/database-events.ts   # `flushBatch`, `releaseSavepointLayer`
  - packages/quereus/src/core/database-materialized-views-apply.ts
  - packages/quereus/src/runtime/deferred-constraint-queue.ts   # `rekeyBucket`, `cloneAll`, `merge`
  - packages/quereus/test/stress.spec.ts
  - packages/quereus/test/runtime/deferred-constraint-queue.spec.ts   # new
  - packages/quereus/test/incremental/transaction-merge.spec.ts
  - docs/incremental-maintenance.md   # § Recording changes
difficulty: medium
---

# What was built

**The overflow.** `appendAll(target, source)`, a plain loop, replaces `target.push(...source)` at every place the ticket listed, and for the undo actions in `TransactionManager.releaseSavepointLayer`. Order is unchanged.

**The lost check.** `releaseSavepointLayer` now merges the change log while every layer is still in place, and only then removes a layer of each kind. The rollback after a failed release therefore takes the statement's own layers and not the enclosing savepoint's.

# Where this goes further than the ticket

The ticket accepted that, when the merge throws, records already merged stay in the parent's layer. That loses the check the ticket wanted to keep. A statement that moves the bad row's key has a delete of that row in its layer. Merging the delete drops the parent's insert record, or hides the one below the parent, and commit then skips the check because the row looks gone. This was run: with merge-first alone, both tests named "keeps the check of a row written …" fail.

So `mergeLayerInto` merges all or nothing. Adding a key to a `Map` is the only step that can throw (measured: `RangeError: Map maximum size exceeded` at 8,388,608 entries on Node 24.2). Keys the parent lacks go in first and are removed again on a failure. Records for keys the parent already holds are merged afterwards, when nothing can throw. The cost is one extra lookup per record when the parent already has that table; it was not benchmarked.

`releaseSavepoint` removes each name together with its layer, as the ticket asked. That made a second case possible: `release a` with `b` above it can stop after `b`. The connections were then not told, and a later `rollback to` discarded a row written before the savepoint. `_releaseSavepointBroadcast` now tells the connections the depth that was actually reached.

# Tests

Each fails on the unfixed code unless noted.

`test/stress.spec.ts`, "Writes of 150K rows":
- many inserts into a table with a foreign key in one transaction: commit evaluates every check.
- a bad row before a large insert in one savepoint: the large insert succeeds, and commit refuses.
- listeners, with and without a savepoint open at commit: both listener kinds receive every row.
- a delete that empties a materialized join.

`test/runtime/deferred-constraint-queue.spec.ts`: releasing a layer, evaluating from an open layer, and renaming onto a name that already has checks. Each counts the checks that ran. These were only run on the fixed code.

`test/incremental/transaction-merge.spec.ts`, "a savepoint release that throws":
- the check survives for a bad row written in the enclosing savepoint. Fails with the old `database-transaction.ts`.
- the same for a bad row written before that savepoint. Passes with the old file; it fails with merge-first alone.
- connections and engine stay at the same depth after a partial release. Fails with the old `_releaseSavepointBroadcast`.

These three make `Map.prototype.set` throw for one key while a release runs, so they do not depend on private method names.

# Validation

- The whole engine suite (run in four parts), lint, the type check of the tests and the engine build pass. The `quereus-isolation`, `quereus-store` and `quereus-sync` suites pass against that build.
- The three spec files also pass with the fork, context, representation and column strict flags and with `QUEREUS_TEST_STORE`. The full `yarn test:store` and the full strict suites were not run.
- One-off runs of 150,000 rows finished without an overflow: cascade delete, an update that moves every key, an assertion, a watcher, `returning`, an aggregate view, a single-table view, and an update through a materialized join. So did 130,000-row inserts and deletes on the store module, bare and isolated, over the in-memory key-value store.

# Known gaps

- **Test time.** The five stress cases take about 2.5 to 7 seconds each, about 20 seconds together, in every leg that runs the suite. The ticket said to move slow ones to the slow set, but the repo has none. The ticket's "one insert with a foreign key" case was dropped (about 6 seconds): the bad-row case covers its release and the many-inserts case covers its commit. Cut further if this is still too much.
- The appends for schema events, collision events, undo actions and the aggregate-view fallback were changed but have no test at this size.
- Nothing was measured in a browser or in React Native, where the stack and `Map` limits may differ.
- Other `push(...x)` calls remain under `src/runtime` (`emit/aggregate.ts`, `emit/hash-aggregate.ts`, `emit/window.ts`, `emit/dml-executor.ts`, `foreign-key-actions.ts`). From reading, they spread columns, key parts or instructions and not rows. No lint rule stops a new per-row spread.
- A transaction that writes more rows to one table than a `Map` holds still fails. It now fails cleanly.

# Found on the way

Releasing a savepoint forgets that a table was written when its writes cancelled out. It was so before this work and is filed as `bug-a-released-savepoint-forgets-a-table-whose-writes-cancelled-out` in `backlog/`. It would be fixed in `mergeLayerInto`.
