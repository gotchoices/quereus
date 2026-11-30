description: When a program stops reading the results of an `update … returning` or `delete … returning` early, the engine now still runs its end-of-statement work (foreign-key checks, materialized-view refresh) over the rows already changed, instead of skipping it and committing a possible foreign-key violation.
architecture: docs/runtime-dml.md#statement-level-atomicity
files:
  - packages/quereus/src/runtime/emit/dml-executor.ts (`runWithStatementSavepoints`: local `finishStatement`, `loopSettled` flag, inner `finally`)
  - packages/quereus/src/core/database.ts (`_iterateFinalizing` doc comment)
  - packages/quereus/test/runtime/fk-restrict-runtime.spec.ts (RESTRICT reproduction)
  - packages/quereus/test/incremental/maintenance-equivalence.spec.ts (materialized-view reproduction, added in review)
  - docs/runtime-dml.md, docs/mv-maintenance.md, docs/incremental-maintenance.md
----
# Abandoned DML statement runs its end-of-statement work

## What landed

`runWithStatementSavepoints` (`runtime/emit/dml-executor.ts`), the async generator all three DML operations run through, used to run its end-of-statement work only after the row loop ran out. A consumer that stopped reading a `… returning` statement (`break`, `db.get()`, a `limit` over it) closed the generator at its `yield`, which skipped that work: the batched RESTRICT probe never ran (an autocommit statement then committed an orphaned child), deferred materialized views were never flushed (they lagged their sources), and the statement savepoint was never released.

The end-of-statement work is now a local closure, `finishStatement` (RESTRICT probe → deferred materialized-view flush → savepoint release; rollback and rethrow on failure). The row loop's `try/catch` has a `finally` that runs it when the generator was closed at its yield (`loopSettled` still false). A failure there propagates out of `return()`; through `_iterateFinalizing` it lands in the `catch`, so the implicit transaction rolls back and the consumer's `break` raises the error.

## Review findings

**Diff read first** (`ticket(implement): dml-abandoned-statement-runs-end-of-statement-work`). Control flow checked by reading against the language's generator rules:

- Abandon path: the `for await` closes the source iterator before the inner `finally` runs; `finishStatement` runs once there, and the return completion then skips the normal-path `await finishStatement()`. No double run.
- If closing the source iterator throws on abandon, the throw replaces the return completion and lands in the `catch` (which sets `loopSettled`), so the ordinary error path handles it. Correct.
- Error path, `keptRowsFailure` path and normal completion are unchanged in behaviour; `return()` before the first pull never enters the body. Correct.
- Side note: before this change an abandoned `statement`-mode generator also left its `__stmt_atomic_N` savepoint on the stack (neither released nor rolled back). The fix closes that leak too.

**The implementer's open question — outer error in flight.** Checked: data-change, schema and collision events are batched in per-savepoint layers (`database-events.ts` `beginSavepointLayer` / `rollbackSavepointLayer`), and materialized-view maintenance writes go to the backing connection's pending transaction layer under the same savepoint stack. So when `finishStatement` runs during an outer failure and the outer statement then rolls back, nothing leaks out. It is wasted work on a failing path only. No action.

**Consumers that stop early, run as a throwaway spec (deleted):** all passed.

- `db.get('delete from ap returning id')` with a RESTRICT child raises the RESTRICT error and leaves both tables unchanged.
- `with c as (delete from ap returning id) select id from c limit 1` with a RESTRICT child raises and leaves `ap` unchanged (the data-modifying CTE is buffered, so it runs to completion anyway).
- Abandon inside `begin … commit`, followed by `savepoint` / `rollback to` / `release` / `commit`: the savepoint stack stays balanced and the abandoned statement's single deletion survives.

**Gap found and fixed — the materialized-view half was unpinned.** The implementer's only test covered the RESTRICT probe. Confirmed the materialized-view half is a real defect: with the abandon branch disabled, `db.get('delete from t returning id')` left a `group by` materialized view reporting `c: 2` for a group with one remaining row. Added `maintenance-equivalence.spec.ts` › residual arms › "a RETURNING consumer that stops early still flushes the rows it processed": it fails without the fix (`MV backing diverged from live body`) and passes with it.

**Tests under review.** The RESTRICT test added by the implementer is the bug's reproduction at the runtime layer — kept. No implementer test was cut; none restated the implementation.

**Docs.** runtime-dml.md and mv-maintenance.md reflect the new behaviour. Fixed stale references to the old flush name (`flushDeferredRebuilds` → `flushDeferredMaintenance`) in docs/incremental-maintenance.md (two places) and in comments in `maintenance-equivalence.spec.ts` and `maintained-parent-fk.spec.ts`.

**Source hygiene.** The `finishStatement` comment block is long but states why (ordering, why the kept-rows and abandon paths need the same work), not what each line does. File size unchanged in kind. Types, error handling and resource cleanup (`disconnectVTable` in the outer `finally`) unaffected. Nothing to change.

**Tripwires / tickets filed:** none. The only conditional concern (redundant flush work while an outer error unwinds) is a cost only on an already-failing path and has no cheap fix worth a note.

**Not changed, by design:** a consumer that stops early keeps the rows processed so far (`db.get()` on `delete … returning` deletes only the first row). That is the semantics the plan chose and docs/runtime-dml.md now states; this review did not reopen it.

## Validation

- `yarn workspace @quereus/quereus test`: 11203 passing, 23 pending, 0 failing.
- `yarn workspace @quereus/quereus lint`: exit 0.
- `yarn test:store` not run (no store-specific code touched).
