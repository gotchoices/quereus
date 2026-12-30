---
description: One statement or transaction that wrote more than about 120,000 rows failed with "Maximum call stack size exceeded" when the table had a foreign key or someone listened to changes, and the failure could let a row that breaks a foreign key be stored. Both are fixed.
architecture: docs/runtime.md
files:
  - packages/quereus/src/util/append-all.ts
  - packages/quereus/src/core/database-transaction.ts   # `mergeLayerInto`, `removeRecordsOf`, `releaseSavepoint`, `releaseSavepointLayer`
  - packages/quereus/src/core/database.ts   # `_releaseSavepointBroadcast`
  - packages/quereus/src/core/database-events.ts
  - packages/quereus/src/core/database-materialized-views-apply.ts
  - packages/quereus/src/runtime/deferred-constraint-queue.ts
  - packages/quereus/test/stress.spec.ts
  - packages/quereus/test/runtime/deferred-constraint-queue.spec.ts
  - packages/quereus/test/incremental/transaction-merge.spec.ts
  - docs/incremental-maintenance.md   # § Recording changes
difficulty: medium
---

# What was built

- **The overflow.** `appendAll(target, source)`, a plain loop, replaces `target.push(...source)` wherever the list can hold one element per row: change events, queued constraint checks, undo actions and materialized-view maintenance operations.
- **The lost check.** Releasing a savepoint merges its change log into the parent while every layer is still in place, and merges all of it or none of it. A failed release followed by the usual rollback therefore costs the enclosing savepoint nothing.
- **Partial release.** When `release a` stops after releasing a savepoint above `a`, the connections are told the depth that was reached, so they stay in step with the engine.
- **A released savepoint keeps every table it wrote** (added in review). A table the parent layer has no entry for is moved into it whole instead of being copied record by record.

# Review findings

**Checked:** the implement diff; every caller of a savepoint release and every reader of the change log; the memory connection's release and rollback; the remaining array spreads in the engine, store, isolation and sync packages; the tests as code; the docs.

**Fixed in this pass**
- *A released savepoint forgot a table whose writes cancelled out.* The implementer filed this as `bug-a-released-savepoint-forgets-a-table-whose-writes-cancelled-out`. `mergeLayerInto` now hands the table's row map to a parent that has no entry for it. That fixes the bug, needs no copy, and cannot reach the `Map` limit. The backlog ticket is deleted. An assertion added to the existing "savepoint INSERT-then-DELETE" test covers it.
- *Two failure tests no longer reached the failure* after that change, because their parent layers had no entry for the table. Their setups now write the table in every layer released into.
- *Test time.* Two of the five 150,000-row cases were removed (about 8 seconds together). "Many inserts" repeated what the bad-row case and the queue tests cover, and "listeners without a savepoint" repeated the case with one. The remaining three take about 9 seconds.
- *Docs.* `docs/incremental-maintenance.md` states the moved-whole rule.

**Tests confirmed to fail on broken code.** With the spread, the merge-in-one-pass order and the old release broadcast put back temporarily, all three stress cases, all three queue tests and all three failed-release tests failed. This also covers the queue tests, which the implementer had only run on fixed code. The new assertion was not run against the old merge.

**Major findings:** none, so no new ticket.

**Tripwires:** none added. The spreads that remain in `src/runtime`, the store, isolation and sync packages carry columns, key parts, schema objects or small groups, from reading. The one in `quereus-sync/src/sync/wire.ts` (bytes of a blob) already has its own `NOTE:`. The comment on `appendAll` says when to use it.

**Left as is**
- The appends for schema events, collision events, undo actions and the aggregate-view fallback have no test at this size. They call the same helper, so a test for each would only repeat it.
- A transaction that writes more rows to one table than a `Map` holds (8,388,608 on Node 24) still fails, now cleanly. The doc says so.
- Nothing was measured in a browser or in React Native.

# Validation

The whole engine suite (four parts, 11,664 passing), lint with the test type check, and the library build pass. The `quereus-isolation` (512), `quereus-store` (2,194) and `quereus-sync` (885) suites pass against that build. In store mode only the tests matching "savepoint", "transaction" or "150K" were run (420 passing). The full `yarn test:store` and the strict suites were not run.
