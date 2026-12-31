description: A limit on how much work one statement may do should also cover the extra work the engine does on the statement's behalf, such as deleting thousands of dependent rows or updating stored views.
prereq: feat-statement-work-limit
architecture: docs/runtime.md
files:
  - packages/quereus/src/core/database.ts                              # exec mutex scopes: serializedIteration l.1065, _execBatchAutocommit l.1457, _execBatchAsTransaction l.1475, _evalGenerator l.2881, _executeSingleStatement l.1270; flag precedent _setFkRestrictSuppressed l.3354
  - packages/quereus/src/core/statement.ts                             # _iterateRowsRawInternal l.538, _iterateRowsRaw l.737, concurrentIteration, _iterate*Serialized
  - packages/quereus/src/runtime/work-limit.ts                         # WorkBudget, WorkLimitError
  - packages/quereus/src/core/database-materialized-views-apply.ts     # runScheduler l.362, hand-built context
  - packages/quereus/src/core/database-assertions.ts                   # executeResidualPerTuple l.543, hand-built context
  - packages/quereus/src/runtime/deferred-constraint-queue.ts          # runDeferredRows l.422, hand-built context
  - packages/quereus/src/core/derived-row-validator.ts                 # validateDerivedRowImage l.438, hand-built context
  - packages/quereus/src/runtime/emit/dml-executor.ts                  # OR FAIL savepoints: keepsEarlierRows l.98, runWithStatementSavepoints l.1058
  - packages/quereus/src/runtime/emit/alter-table.ts                   # rebuildViaShadowTable
  - packages/quereus/src/runtime/emit/schema-declarative.ts            # unwindJournal / runJournalInReverse
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts     # cleanup drops at l.699, l.726, l.2059
  - packages/quereus/src/runtime/types.ts, packages/quereus/src/common/types.ts   # doc comments of workBudget and workLimit
  - packages/quereus/test/work-limit.spec.ts
  - docs/runtime.md                                                    # § Work limit
  - docs/runtime-dml.md, docs/sql-dml.md, docs/usage.md
difficulty: medium
----
# The work limit covers statements the engine issues itself

`{ workLimit }` is held in the `RuntimeContext` of the statement the caller ran. Foreign-key actions, filling and maintaining materialized views, assertion and deferred checks, checks of existing rows by `alter table`, `apply schema` steps, and the SQL given to `execution_trace()` / `row_trace()` run with a fresh context, so their rows are not counted. After this change, rows produced by work a statement causes count against that statement's limit, and passing it fails the statement and undoes its changes.

Measured on HEAD, 2026-12-31. Each of these completed; each must fail with `WorkLimitError`. `B` has 300 rows.

| statement | limit | work done |
|---|---|---|
| `delete from P where id = 1`, 20,000 children `on delete cascade` | 100 | 20,000 rows |
| `create materialized view M as select a.id as aid, b.id as bid from B a cross join B b` | 1,000 | 90,000 rows |
| `alter table B add constraint nonneg check (v >= 0)` | 100 | 300 rows |
| an insert that makes an assertion check run over `B cross join B` | 1,000 | 90,000 pairs |
| `commit` of an explicit transaction with that insert in it | 1,000 | 90,000 pairs |
| `insert into B values (1001, 1)`, with `M` to maintain | 100 | re-runs the body |
| `select count(*) from execution_trace('select count(*) from generate_series(1, 400000)')` | 1,000 | 400,000 rows |
| `apply schema` that creates `M` | 1,000 | 90,000 rows |

## Design: the running statement's budget lives on the `Database`

The plan ticket asked for the limit to follow the abort signal. The signal turned out not to travel: it reaches only the batched foreign-key actions (`flushFkActionBatch`). Passing the budget by argument would change some 40 signatures and miss the next site someone adds. Instead, `Database` holds the budget of the statement that holds the execution mutex, as it already holds `_fkRestrictSuppressed` and `_schemaUnwinding`. Every nested run reads it. This is safe because everything except a mutex-free committed read is serialized by the mutex, and a committed read cannot issue nested statements (`_isConcurrentReadEligible` refuses writes and all table-valued functions). Engine work that has a mutex hold of its own (automatic `analyze`, `refreshAllMaterializedViews`, `ingestExternalRowChanges`, catalog import) finds no budget there and stays unlimited.

```ts
// Database
private statementWorkBudget: WorkBudget | undefined;
/** @internal Budget of the statement holding the execution mutex; every run nested in it counts here. */
_statementWorkBudget(): WorkBudget | undefined;
/** @internal Runs work that must finish whatever has been spent: an undo, or a step past the point of no return. */
async _withoutWorkLimit<T>(work: () => Promise<T>): Promise<T>;   // clears, restores in finally
/** Runs one statement, its commit included, under a fresh budget. */
private async underWorkLimit<T>(limit: number | undefined, work: () => Promise<T>): Promise<T>;
```

**Who sets it** (the budget must outlive the run and cover the implicit commit, where deferred checks and assertions run):

- `serializedIteration` takes `workLimit`, sets the budget around `yield* this._iterateFinalizing(body)`, and clears it in a `finally` before the mutex is released. `_iterateSerialized` gains the parameter. Validate the limit before taking the mutex, next to `throwIfAborted`.
- `_execBatchAutocommit`: `underWorkLimit` around each statement together with its `_finalizeImplicitTransaction`.
- `_execBatchAsTransaction`: around each statement, and separately around the batch's own `_commitTransaction()`.
- `_evalGenerator` with several statements: a fresh budget before each statement. The commit happens once, at the end, so its checks count against the last one.

**Who reads it:**

- `_iterateRowsRawInternal` and `_executeSingleStatement` put `_statementWorkBudget()` in the context. A committed read (`readCommitted`) instead makes its own from its `workLimit` option and never reads the shared one. Drop the `workLimit` parameter from `_executeSingleStatement`, `_iterateRowsRaw` and the batch/eval helpers that only passed it on.
- The four hand-built contexts that can run a query: `runScheduler`, `executeResidualPerTuple`, `runDeferredRows`, `validateDerivedRowImage`. The scalar, synchronous ones (`const-evaluator`, `database-materialized-views-analysis`) need nothing.

No change is needed at `InternalStatementCache`, `foreign-key-actions.ts`, `fk-statement-batch.ts`, `constraint-builder.ts`, `collectBodyRows` or `explain.ts`: they run through `Statement`.

## Decisions

**Checks made at commit count.** In autocommit they count against the statement whose commit runs them. In an explicit transaction they count against the `commit` statement, under its own limit; going over fails the commit and rolls the transaction back, exactly as a violated assertion does. `db.commit()` takes no options and has no limit.

**A caught limit error cannot hide the overrun.** `spent` never goes down, so the next counted row throws again. The trace functions catch every error of the traced statement and then yield rows, and the first of those trips the limit. Say so in a comment at `spendWork`; do not add rethrows to `explain.ts`.

**The caller always sees `WorkLimitError`.** `apply schema` wraps a failed step in a plain `QuereusError` (`executeMigrationStep`, `executeSeedRow`, `recreatedObjectBrokeCheck`, `throwFailedApply`). At the boundary that owns the budget (`underWorkLimit`, `serializedIteration`), if the budget is overspent and the error is not a `WorkLimitError`, throw one whose `cause` is the original and whose message includes the original's, so a "could not be restored" text is kept. Finalize the transaction with the original error first.

**Undo runs without the limit.** Undo that itself hit the limit would leave the damage in place. Wrap in `_withoutWorkLimit`:

- `unwindJournal` in `schema-declarative.ts` (both callers);
- the `drop table if exists` cleanup in `rebuildViaShadowTable`, and everything after its `_commitTransaction()`: between the DROP and the RENAME the only copy of the rows is in the shadow table, so those steps must finish;
- the three best-effort `dropTable` cleanups in `materialized-view-helpers.ts` (l.699, l.726, l.2059), whose foreign-key guard runs a probe.

**`or fail` stopped by the limit keeps no rows.** Today, in an explicit transaction, `insert or fail` stopped by the limit keeps the rows before that point (measured: 83 of 1,000 kept). Once maintenance counts, that becomes corruption: the end-of-statement flush of deferred view maintenance would fail at once on the spent budget, with no statement savepoint to undo the kept rows, and the view would no longer match its source. `or fail` is about constraint violations. So: in `runWithStatementSavepoints`, `row` mode also opens the statement savepoint when `ctx.workBudget` is set, and `keepsEarlierRows` answers false for a `WorkLimitError`. Without a limit nothing changes.

## Edge cases & interactions

Verify by inspection unless a test is named.

- A limited iterator parked between rows holds the mutex and its budget. A committed read running meanwhile must neither count against it nor be stopped by it. **Test**: park a limited `eval` after one row, run an unlimited `{ readConcurrency: 'committed' }` count over 200 rows, then finish the first under its limit.
- The budget is cleared on every exit: normal end, `break`, error, abort, `close()` of a parked iterator, and a failed commit. **Test**: after a stopped statement, an unlimited statement on the same database completes.
- Early `return()` by the consumer: `finishStatement` and the commit still run inside the budget, and a limit error there surfaces from `return()`.
- `workLimit` that is invalid still throws MISUSE from every entry point, before any work (existing test), and leaves the mutex free.
- Cascade that recurses into itself, and the `InternalStatementCache` busy fallback: all levels share one budget.
- The commit-time failure in `exec({ transaction: true })` must not roll back twice (existing `isInTransaction` guard).
- `create materialized view` stopped mid-fill leaves no table behind. `alter table … add constraint` stopped leaves the constraint absent. `apply schema` stopped restores the catalog. `alter primary key` through the shadow table stopped during the copy leaves the original intact and no shadow.
- A `refresh` that reshapes its table commits early. Stopped after that commit, it keeps the committed rows and marks the view stale, as for any other error there. Document, do not change.
- Rename propagation and view restoration catch errors and leave a view stale (`failMaterializedViewRenamePropagation`, `restoreUnaffectedMaterializedViews`). Confirm they only plan and never iterate rows; if one does iterate, a caught limit error there needs handling.
- Post-commit watchers and automatic statistics must not be charged: they run no SQL inside the hold, or take their own hold.
- Parallel branches already share the budget by reference.

## Tests (`packages/quereus/test/work-limit.spec.ts`)

- One table-driven case per row of the table above: stopped with `WorkLimitError` and the right `limit`, and the change undone (children still 20,000; no table `M`; row not inserted; `apply schema` leaves the catalog as it was).
- The same cascade completes under an ample limit (guards against double counting run away; pick the limit from a measured count with room).
- `insert or fail` in an explicit transaction, stopped by the limit, with a materialized view over the table: no rows kept, and the view equals its body.
- The two tests named under Edge cases.

## TODO

- Add the budget field, `_statementWorkBudget`, `_withoutWorkLimit`, `underWorkLimit` to `Database`; wire the four setters and the readers; remove the dead `workLimit` parameters.
- Extend `WorkLimitError` with an optional `cause`, and convert at the boundary.
- Wrap the undo sites.
- Change the `or fail` savepoint choice under a limit, with its comments (`DmlSavepointMode`, `runWithStatementSavepoints`).
- Tests.
- `docs/runtime.md` § Work limit: move engine-issued statements from "Not counted" to "Counted"; state the commit rule, the multi-statement `eval` rule, that undo and the engine's own background work are not counted, and that maintaining a view one row for one row without running its body is not counted. Still not counted: work inside a module or scalar function, `analyze` and other one-pass schema work that runs no SQL. Update the `or fail` text in `docs/runtime-dml.md` (l.34) and `docs/sql-dml.md` (l.49), `docs/usage.md` § Bounding a statement's work, and the doc comments on `StatementOptions.workLimit` and `RuntimeContext.workBudget`.
- Run `yarn workspace @quereus/quereus run test`, `yarn lint`, `yarn typecheck` and the docs check.
