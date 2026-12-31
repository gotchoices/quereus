description: A limit on how much work one statement may do now also covers the extra work the engine does on the statement's behalf, such as deleting thousands of dependent rows or updating stored views, and a write stopped by the limit is undone wherever it was stopped.
architecture: docs/runtime-work-limit.md
files:
  - packages/quereus/src/core/database.ts                              # § Work Limit: the shared budget, _withoutWorkLimit, _openWorkLimitSavepoint
  - packages/quereus/src/core/statement.ts                             # _iterateRowsRawInternal
  - packages/quereus/src/runtime/work-limit.ts
  - packages/quereus/src/runtime/emit/alter-table.ts, packages/quereus/src/runtime/emit/schema-declarative.ts, packages/quereus/src/runtime/emit/materialized-view-helpers.ts   # undo runs without the limit
  - packages/quereus/test/work-limit.spec.ts
  - docs/runtime-work-limit.md
----
# The work limit covers statements the engine issues itself

`{ workLimit }` counts the rows of the caller's statement and of everything the engine runs because of it: foreign-key actions, filling and maintaining materialized views, checks made at commit, checks of existing rows by `alter table`, `apply schema` steps, and the SQL given to `execution_trace()` / `row_trace()`. `Database` holds the budget of the statement that holds the execution mutex, until its implicit commit has finished; nested runs read it from there. A committed read has a budget of its own. Undo runs without a limit.

A writing statement under a limit runs in one savepoint opened by the statement runner. Passing the limit rolls it back, `or fail` included.

## Review findings

**Major, fixed here: a stopped write could keep rows inside an open transaction.** With the memory module and default plans, a 20-row `insert`, `insert or fail`, `update` or `delete` in `begin … commit` was run under every limit up to its cost. 20 of the 99 limits that stopped the insert left rows behind, and a later `commit` would have stored them. Writes through a view with `returning`, and `with` clauses that write, leaked at more limits. The limit can pass on a row the write executor has just yielded, which closes the executor like a consumer that stopped reading, or after the executor has finished. In both cases its savepoint is released, not rolled back. Autocommit was not affected. The new savepoint (`Database._openWorkLimitSavepoint`) spans the whole statement, and the same sweep now leaves nothing. It replaces the implement stage's `or fail` handling in `dml-executor.ts`, which is back to its earlier text.

**Same cause without a limit: added to an open ticket.** In an open transaction, an error raised in `returning` keeps the rows written before it. `bug-data-modifying-cte-survives-failed-main-statement-in-transaction` already tracks that cause; the reproduction and a possible fix were added there, and its likelihood raised to `unusual`.

**Minor, fixed: the docs said only one kind of stopped statement is not undone completely.** There are three, now listed in `docs/runtime-work-limit.md` § Undoing a stopped write. `apply schema` stopped during seeding or by its commit checks keeps the migrated schema, as for any error there. In an explicit transaction, a write run through `execution_trace()` stays if it finished before the outer statement passed the limit; this was left as it is, being a debugging function.

**Known gap from the handoff, narrowed.** A writing statement that overspends while some code swallows the error now fails when its savepoint closes. For a statement that writes nothing the gap stands; no site that does this was found.

**Checked by reading:** the implement diff; every place that builds a `RuntimeContext` (the ones without a budget evaluate scalars only); the `catch` blocks in the DDL, view, commit and trace code that could swallow or wrap the error; committed reads, which cannot reach a function that runs SQL; mutex and budget cleanup on error and on early `return()`.

**Checked by running, no defect:** `add column` with a check, `set maintained as`, `refresh`, creating a maintained table, a cascading update, a guarded `drop table`, and assertions and deferred checks at commit. Each was stopped by a limit and left the old state. For all but the maintained-table create and the `drop table`, a following unlimited statement then worked.

**Tests:** the single-limit `or fail` test was replaced by four that try every limit up to the statement's cost (insert, `or fail`, a view with `returning`, a writing `with`) and compare the table with its materialized view each time. The others were kept; each covers a separate path.

**Tripwires:** none. The cost of a new hand-built `RuntimeContext` that forgets the budget is already tracked by `debt-runtime-context-built-by-hand-at-every-run-site`.

**Performance:** a limited write opens one more savepoint; nested writes share it. Without a limit nothing changes.

**Results:** `packages/quereus` suite 11,860 passing, 23 pending, no failures, plus 27 performance specs. Lint, typecheck and `docs:check` pass. `work-limit` and the SQL logic tests also pass with the fork, context and representation strict modes on together (453).

**Not run:** `yarn test:store`, the columns strict mode, and the other packages' tests, which load the engine from a `dist` that was not rebuilt. A `refresh` or `set maintained as` that reshapes its table was not stopped after its early commit; that behaviour is still known from reading only.
