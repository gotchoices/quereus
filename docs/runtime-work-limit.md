# Runtime Work Limit

> **Stability: Internal** — see [Stability Tiers](stability.md#tiers).

`StatementOptions.workLimit` bounds one statement by the rows it processes, for a host that runs SQL it did not write and must not let one statement hold the thread or fill memory. No timer is involved: an `AbortSignal` cannot stop a statement that never yields to the event loop, but a count is checked where the rows are processed. At the first row past the limit the statement throws `WorkLimitError` (`StatusCode.INTERRUPT`) from inside the operator, and a write is undone as for any other statement error. `or fail` keeps no rows then, because the rows it keeps would still need their materialized views maintained. Each execution of a prepared statement, and each statement of an `exec` or `eval` batch, starts with the whole limit. The count follows the plan, so it changes with table sizes, statistics and engine version, and a prepared statement's first execution can cost more than later ones, which reuse its folded constants; leave room above what legitimate statements need.

A satellite of [Quereus Runtime](runtime.md).

## What counts

- **Every row an operator yields**, each time it yields it: a scan, join, sort, table-valued function, recursive CTE or sub-program. The scheduler wraps each instruction's output in a counting stream while `RuntimeContext.workBudget` is set (`withWorkLimit`, `runtime/scheduler.ts`; `runtime/work-limit.ts`). Sub-programs and parallel branches share the budget by reference. A scalar value does not count, a JSON array included.
- **Every buffered row an operator visits again without yielding it**, which the operator reports itself (`spendWork`): a pair a hash or merge join tests against the rest of its condition; a left row that a `right` or `full` nested-loop join reads again for each right row; a row a window frame adds up again, or passes while looking for its bounds. An operator whose work can exceed its input and output rows must do the same.
- **Folded constants.** A constant relation folded at plan time is evaluated when first read, under the reading execution's budget ([Constant Folding § 5](optimizer-const.md#5-folding-relational-constants)).
- **SQL the engine runs because of the statement**: foreign-key actions and checks, filling, refreshing and maintaining materialized views, checks of existing rows by `alter table`, the steps and seed rows of `apply schema`, and the SQL text given to `execution_trace()` or `row_trace()`.
- **Checks made at commit** (assertions, deferred constraints). In autocommit they count against the statement the commit ends. In an explicit transaction they count against the `commit` statement, under the limit it was given; passing it fails the commit and rolls the transaction back, as a violated assertion does. `exec` with `{ transaction: true }` gives its commit a whole limit of its own. A multi-statement `eval` in autocommit commits once, at the end, so its checks count against the last statement. `db.commit()` takes no options and has no limit.

## What does not count

- Work inside a module's own `query()` before it yields a row, and a scalar function's own loop.
- One-pass work of a schema statement or `analyze` over a table's rows that runs no SQL.
- Maintaining a materialized view without running its body, where the changed rows alone give the new ones: a view that maps source rows one for one, or an aggregate kept up to date by adding and subtracting.
- Undo. What a stopped statement did is taken back whatever it has spent: the undo steps of a failed `apply schema`, the drop of a table that could not be filled. Likewise the last steps of an `alter primary key` that rebuilds the table, once the copied rows are committed.
- The engine's own background work, and calls that are not statements: automatic `analyze`, `refreshAllMaterializedViews`, `ingestExternalRowChanges`, catalog import.

## Undoing a stopped write

A writing statement under a limit runs inside a savepoint of its own (`Database._openWorkLimitSavepoint`), opened by whichever runner executes the statement and closed when its rows have ended. If the limit was passed, closing it rolls the writes back and raises `WorkLimitError` in place of any other error. The savepoints of the [DML executor](runtime-dml.md#statement-level-atomicity) are not enough: the limit can pass on a row the executor has just yielded, which closes it like a consumer that stopped reading and so keeps its rows, or later, in the statement that reads its `returning`. A statement nested in one that has the savepoint open does not add another.

Some stopped statements are not undone completely:

- `apply schema` stopped while it writes seed rows, or by the checks of its commit, keeps the migrated schema and loses the seed rows, as for any other error there ([Failure and restoration](schema-declarative.md#failure-and-restoration)).
- A `refresh materialized view` or `set maintained as` that also changes the stored columns can commit its new rows part-way. Stopped after that, it keeps them and marks the view stale, as for any other error at that point.
- In an explicit transaction, a write run through `execution_trace()` or `row_trace()` stays if it finished within the limit and the tracing statement passed it afterwards.

## How it reaches nested runs

The budget belongs to the statement that holds the execution mutex, and `Database` keeps it from the start of the statement until its implicit commit has finished. Everything the statement causes runs inside that hold, so whoever builds a `RuntimeContext` for a query takes `workBudget` from `Database._statementWorkBudget()`; a new site that does not would run unlimited. A [committed read](module-committed-reads.md) holds no mutex, cannot issue statements, and has a budget of its own. Work that must finish runs under `Database._withoutWorkLimit`. The count never goes down, so code that catches a `WorkLimitError` only delays it to the next counted row, and a step that wraps the error (`apply schema`) still surfaces as a `WorkLimitError`, with the wrapped error as its `cause` and its text in the message.
