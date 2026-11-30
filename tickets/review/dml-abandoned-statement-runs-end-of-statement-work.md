description: When a program stops reading the results of an `update … returning` or `delete … returning` early, the engine now still runs its end-of-statement work (foreign-key checks, materialized-view refresh) over the rows already changed, instead of skipping it and committing a possible foreign-key violation. Review the change.
architecture: docs/runtime-dml.md#statement-level-atomicity
files:
  - packages/quereus/src/runtime/emit/dml-executor.ts (`runWithStatementSavepoints`: new local `finishStatement`, `loopSettled` flag, inner `finally`)
  - packages/quereus/src/core/database.ts (`_iterateFinalizing` doc comment only)
  - packages/quereus/test/runtime/fk-restrict-runtime.spec.ts (new reproduction test)
  - docs/runtime-dml.md (§ Statement-Level Atomicity, § Batched RESTRICT)
  - docs/mv-maintenance.md (one sentence in the end-of-statement flush paragraph)
----
# Review: abandoned DML statement runs its end-of-statement work

## What changed

`runWithStatementSavepoints` (`runtime/emit/dml-executor.ts`) is the async generator all three DML operations run through. Its end-of-statement work — the batched RESTRICT probe (`flushFkBatch`), the deferred materialized-view flush (`_flushDeferredMaintenance`), and the statement savepoint release, with rollback-and-rethrow if any of them throws — used to sit after the row loop only. A consumer that `break`s out of a `… returning` statement calls the generator's `return()` while it is suspended at `yield`, which skipped that block entirely; `_iterateFinalizing` then committed the implicit transaction with the RESTRICT probe never run.

Now:

- That block is a local closure, `finishStatement`, defined right after the statement savepoint opens.
- The row loop's `try/catch` gained a `finally`. A `loopSettled` flag is set when the loop runs out and at the top of the `catch`; in the `finally`, `!loopSettled` means the generator was closed at its yield, and `finishStatement()` runs there. The normal path still calls `finishStatement()` after the loop, followed by the existing `keptRowsFailure` rethrow.
- By the time the `finally` runs, the `for await` has already closed the source iterator (the language closes it before leaving the loop on a `return` completion), so the flushes do not run with a source scan still open.
- If `finishStatement` throws on the abandon path, the statement savepoint is rolled back inside it and the error propagates out of `return()`. Through `_iterateFinalizing` that lands in its `catch` (a `yield*` whose delegate's `return()` throws becomes a throw at the `yield*`), so the implicit transaction rolls back and the consumer's `break` raises the error. The `_iterateFinalizing` doc comment now says so.

Docs: runtime-dml.md § Statement-Level Atomicity gained a paragraph "An abandoned statement keeps the rows it processed"; its end-of-statement paragraph was also corrected (it named a function, `_flushDeferredRebuilds`, that no longer exists, and said only the full-rebuild arm was deferred, omitting the residual arms and the RESTRICT probe). § Batched RESTRICT notes the probe also runs on abandon. mv-maintenance.md's flush paragraph got one sentence pointing to the same rule.

## Test added

- `fk-restrict-runtime.spec.ts` — "batched path: a RETURNING consumer that stops early still gets the statement-end probe": the ticket's reproduction (`delete from ap returning id`, `break` after the first row, child references every parent). Asserts the RESTRICT error is raised from the loop exit and both tables are unchanged. Failed before the fix ("expected throw"), passes after.

## Checked but not pinned by a test

Run once as throwaway specs (deleted afterwards), all passed:

- Inside `begin … commit`: an abandoned `delete … returning` that violates RESTRICT raises, rolls back only that statement (an earlier insert in the same transaction survives), and the transaction commits.
- No violation: abandoning `delete … returning` keeps the rows deleted so far, in autocommit and inside an explicit transaction.
- `insert or fail … returning` (`row` mode, no statement savepoint) abandoned after the first row keeps exactly that row.

Edge cases from the implement ticket, by inspection:

- `return()` before the first pull: the generator body never starts, so no savepoint is opened and nothing runs.
- Error from the source or `processRow`: the `catch` sets `loopSettled` first, so the abandon path does not also run.
- A declared FAIL that stopped the loop (`keptRowsFailure`): goes through the `catch`, not the abandon path.
- Cancellation surfacing as an error: error path. A bare `return()` with the signal aborted runs `finishStatement`; its nested probe/flush statements poll the signal and throw, which rolls the statement savepoint back.

## Validation run

- `yarn workspace @quereus/quereus test`: 11202 passing, 23 pending, 0 failing.
- `yarn workspace @quereus/quereus lint`: clean (exit 0).
- `yarn test:store` not run.

## Things for the reviewer to look at

- **An outer error in flight.** When an outer consumer (a nested DML used as a source in a join or CTE) throws while this generator is at its yield, the language calls our `return()` and discards any error it throws in favour of the outer error. So `finishStatement` runs nested statements (the probe, the MV flush) while an outer failure is already unwinding; on success it releases the statement savepoint and the outer statement's own rollback undoes the rows. That is wasted work on a failing path, not a correctness problem as far as I can see — check that no flush has a side effect outside the savepoint stack (for example data-change events fired by maintenance writes before the outer rollback).
- **Ordering inside `finishStatement` is unchanged** (probe before MV flush before release). The sibling ticket `fk-cascade-actions-batch-per-statement` will add cascade actions to this block; with this change they run on abandon automatically.
- **Unrelated stale doc left alone:** docs/incremental-maintenance.md still mentions `_flushDeferredRebuilds`, the old name of `_flushDeferredMaintenance`.
