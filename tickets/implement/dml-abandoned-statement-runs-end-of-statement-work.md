description: When a program stops reading the results of an `update … returning` or `delete … returning` early, the engine skips the work it normally does once a statement ends (foreign-key checks, materialized-view refresh), so a foreign-key violation can be committed. That end-of-statement work should run for the rows already changed.
architecture: docs/runtime-dml.md#statement-level-atomicity
files:
  - packages/quereus/src/runtime/emit/dml-executor.ts (`runWithStatementSavepoints`: the end-of-statement block after the row loop, and the outer `finally`)
  - packages/quereus/src/core/database.ts (`_iterateFinalizing`: commits the implicit transaction when the consumer breaks)
  - packages/quereus/test/runtime/fk-restrict-runtime.spec.ts (home for the reproduction)
  - docs/runtime-dml.md (§ Statement-Level Atomicity, § Batched RESTRICT)
repro: verified
----
# Run the end-of-statement work when a DML statement's consumer stops early

## What happens

`runWithStatementSavepoints` (`runtime/emit/dml-executor.ts`) is an async generator. Its end-of-statement block (the batched RESTRICT probe `flushFkBatch`, then `_flushDeferredMaintenance`, then the statement savepoint release) sits after the `for await` row loop. When the consumer of a `… returning` statement stops iterating (`break` out of `for await`), the generator's `return()` jumps straight from the `yield` to the outer `finally` (which only disconnects the vtab). The end-of-statement block never runs, the statement savepoint is neither released nor rolled back, and in autocommit `_iterateFinalizing` then **commits** the implicit transaction with the rows already written.

Reproduced on the built package (memory module, `pragma foreign_keys = true`):

```sql
create table p (id integer primary key);
create table c (id integer primary key, pid integer references p(id) on delete restrict);
insert into p values (1),(2),(3);
insert into c values (10,1),(20,2),(30,3);
-- consumer: for await (const r of db.eval('delete from p returning id')) break;
```

Result: `p = 2,3`, `c = 10->1, 20->2, 30->3` — parent 1 deleted, child 10 left referencing it, committed. The same skip leaves a full-rebuild or residual materialized view stale against its source.

Today a cascading key does not show this, because its action runs per row before the row is yielded. The sibling ticket `fk-cascade-actions-batch-per-statement` moves cascades to the end-of-statement block too, so without this fix an abandoned `delete … returning` would commit orphaned children. That is why this is its prereq.

## The fix

The rows already processed are complete at the moment of a `yield` (`processRow` has returned and any per-row savepoint has been released). Keep today's meaning of an abandoned statement — the rows processed so far stay — and make it consistent: when the generator is closed early, run the same end-of-statement block over the rows processed so far, then release the statement savepoint. If that block throws, roll the statement savepoint back and let the error propagate out of `return()` (the consumer's `break` then surfaces the error, exactly as an error from the last row would).

Shape: factor the end-of-statement block (flushes + release, with its rollback-on-throw) into one local function; call it after the loop as today, and from the `finally` when the loop neither completed nor threw (track with a flag set after the loop and in the `catch`). `await` is legal in an async generator's `finally` during `return()`. Do not `yield` there.

## Edge cases & interactions

- **Abandon before the first row** (consumer calls `return()` before pulling): nothing was processed; the block runs over empty batches and releases the savepoint. Verify by inspection.
- **`row` mode (`or fail`)**: no statement savepoint; the block runs the flushes and has nothing to release — same as the normal path. Inspection.
- **A declared FAIL already stopped the loop** (`keptRowsFailure`): that path ends by throwing; it is not an abandon. The flag must not treat it as one. Inspection.
- **Error thrown by the source or `processRow`**: rolls back as today; the abandon path must not run after it. Inspection.
- **Nested DML used as a source** (an `insert … returning` consumed by a join or CTE that stops reading): the same generator, so the same fix applies; no separate handling.
- **Cancellation** (`ctx.signal` aborted, then `return()`): the abort surfaces as an error through the loop's `throwIfAborted`, which is the error path, not the abandon path. If the abort arrives only as a `return()` with no error, run the block; its nested statements poll the signal themselves.
- **Docs**: say in § Statement-Level Atomicity that an abandoned statement keeps the rows it processed and runs its end-of-statement work for them; drop nothing from § Batched RESTRICT except to note the probe also runs on abandon.

## Test

One reproduction test in `test/runtime/fk-restrict-runtime.spec.ts`: the script above (batched RESTRICT, `break` after the first `returning` row) must raise the RESTRICT error from the loop exit and leave `p` and `c` unchanged. No separate test for the materialized-view arm — same code path.

## TODO

- Factor the end-of-statement block in `runWithStatementSavepoints` into a local function; call it on normal completion and on early close.
- Add the reproduction test; run `yarn workspace @quereus/quereus test`.
- Update docs/runtime-dml.md as above.
