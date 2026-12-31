description: A limit on how much work one statement may do now also covers the extra work the engine does on the statement's behalf, such as deleting thousands of dependent rows or updating stored views.
prereq: feat-statement-work-limit
architecture: docs/runtime-work-limit.md
files:
  - packages/quereus/src/core/database.ts                              # § Work Limit: statementWorkBudget, _statementWorkBudget, _withoutWorkLimit, underWorkLimit, renewWorkBudget; setters in serializedIteration, _execBatchAutocommit, _execBatchAsTransaction, _evalGenerator
  - packages/quereus/src/core/statement.ts                             # _iterateRowsRawInternal picks the shared budget, or its own for a committed read
  - packages/quereus/src/runtime/work-limit.ts                         # asOverrun, WorkLimitError.cause
  - packages/quereus/src/runtime/emit/dml-executor.ts                  # keepsEarlierRows, runWithStatementSavepoints
  - packages/quereus/src/runtime/emit/alter-table.ts                   # rebuildViaShadowTable
  - packages/quereus/src/runtime/emit/schema-declarative.ts            # unwindJournal
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts     # dropUnfinishedTable
  - packages/quereus/src/core/database-materialized-views-apply.ts, packages/quereus/src/core/database-assertions.ts, packages/quereus/src/runtime/deferred-constraint-queue.ts, packages/quereus/src/core/derived-row-validator.ts   # hand-built contexts, one line each
  - packages/quereus/test/work-limit.spec.ts
  - docs/runtime-work-limit.md                                         # new: § Work limit moved out of docs/runtime.md
difficulty: medium
----
# The work limit covers statements the engine issues itself

`{ workLimit }` used to count only the rows of the statement the caller ran. It now also counts foreign-key actions, filling and maintaining materialized views, checks made at commit, checks of existing rows by `alter table`, `apply schema` steps, and the SQL given to `execution_trace()` / `row_trace()`. Passing the limit fails the statement with `WorkLimitError` and undoes it.

## How it works

`Database` holds the budget of the statement that holds the execution mutex, until its implicit commit has finished. Every nested run reads it through `_statementWorkBudget()`. A committed read holds no mutex, so it makes its own budget and never reads the shared one. Undo, and the steps of the shadow-table primary-key rebuild after its commit, run under `_withoutWorkLimit`. If the budget is overspent and the error is something else (`apply schema` wraps failed steps), the boundary throws a `WorkLimitError` with the original as `cause` and its text in the message.

`insert or fail` stopped by the limit keeps no rows, in either transaction mode: under a limit, `row` mode also opens the statement savepoint. Without a limit nothing changes.

## Differences from the implement ticket

- `docs/runtime.md` went 56 words over the 12,000-word cap that `yarn docs:check` enforces, so § Work limit moved to `docs/runtime-work-limit.md`. A one-line stub keeps the old anchor working, and links and code comments point at the new file.
- The three best-effort table drops in `materialized-view-helpers.ts` became one helper, `dropUnfinishedTable`. It logs a failure at `warn`; the old code swallowed it silently.
- `_evalGenerator` takes no limit: it renews the current budget between statements (`renewWorkBudget`).
- `exec` now validates `workLimit` before parsing, so an invalid limit is refused even for empty SQL.

## Tests added (`packages/quereus/test/work-limit.spec.ts`)

| test | verifies |
|---|---|
| `stops and undoes …` (8 cases) | each row of the original ticket's table: `WorkLimitError` with the right `limit`, nothing left behind, back in autocommit |
| `restores the schema whatever apply schema has spent` | undo is exempt: taking a view back re-runs its old body after the budget is spent. With `_withoutWorkLimit` disabled the view kept its new body |
| `completes a cascade the limit has room for` | no runaway double counting (measured 100,004 rows, limit 150,000) |
| ``keeps no rows of an `or fail` statement it stops`` | no rows kept in an explicit transaction, and the view equals its body |
| `does not count a committed read against the statement it runs beside` | a parked limited `eval` and an unlimited committed read do not share a budget |
| `does not limit the statement that follows a stopped one` | the budget is cleared after a failure |

## Results

`packages/quereus` suite: 11,857 passing, 23 pending, no failures, run as four parallel shards, with the performance specs run separately (27 passing). After the last edits (comments, docs) I re-ran `work-limit`, `alter-primary-key-in-transaction` and `apply-schema-restore` (102 passing). Lint and typecheck of `packages/quereus`, and `docs:check`, pass.

## Checked with a throwaway script, no permanent test

- Primary-key rebuild through the shadow table: stopped during the copy, the original keeps its 500 rows and no shadow remains. With a limit equal to its exact cost (2,000) it completes.
- `or fail` with a real constraint violation under a limit: the earlier rows stay, as before. If the view maintenance that follows passes the limit, no rows stay and the error is `WorkLimitError`.
- Deferred subquery `check`, checks on a maintained table's derived rows, a self-referencing cascade, an atomic `exec` batch, a multi-statement `eval`, and an early `break` out of `insert … returning` (the error surfaces from `return()`).
- An invalid limit throws MISUSE from `exec`, `eval`, `get`, a prepared statement and a committed read, and leaves the mutex free.

## Checked by reading only

- A `refresh` or `set maintained as` that reshapes its table commits early. Stopped after that, it should keep the rows and mark the view stale. Documented, never run with a limit.
- Rename propagation and view restoration catch errors and leave a view stale. They plan bodies and call the module's column rename, and iterate no rows, so no limit error can be swallowed there.
- Post-commit watchers and automatic statistics run no SQL inside the statement's mutex hold.

## Known gaps

- If some code catches the limit error and no counted row follows, the statement succeeds although it overspent. I found no such site: the trace functions always yield at least one row afterwards.
- A new hand-built `RuntimeContext` that forgets `workBudget` runs unlimited. `debt-runtime-context-built-by-hand-at-every-run-site` already tracks that class.
- Not run: `yarn test:store`, the strict-mode suites, and the other packages' tests (they load the engine from `dist`, which I did not rebuild).
