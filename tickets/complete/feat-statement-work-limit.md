description: A program that runs SQL it did not write can now set an upper limit on how much work one statement may do, and a runaway query is stopped with an error instead of freezing the application. Most of it was contributed from outside.
architecture: docs/runtime.md
files:
  - packages/quereus/src/runtime/work-limit.ts                 # WorkBudget, spendWork, limitOutput, WorkLimitError
  - packages/quereus/src/runtime/folded-relation.ts            # a folded constant relation, evaluated at run time and resumable
  - packages/quereus/src/runtime/scheduler.ts                  # withWorkLimit wraps every instruction's output
  - packages/quereus/src/planner/analysis/const-pass.ts        # readsRelation: a scalar over a relation is not folded
  - packages/quereus/src/runtime/emit/window.ts, packages/quereus/src/runtime/emit/bloom-join.ts, packages/quereus/src/runtime/emit/merge-join.ts, packages/quereus/src/runtime/emit/join.ts
  - packages/quereus/src/core/database.ts, packages/quereus/src/core/statement.ts
  - packages/quereus/test/work-limit.spec.ts, packages/quereus/test/optimizer/relational-const-folding.spec.ts
  - docs/runtime.md                                            # § Work limit: what is and is not counted
----
# Per-execution work limit (GitHub pull request #42)

**Author of the contribution: Kyle Bateman (`kjeib`), pull request #42**, commit `cb49852b6709a48b27f3c4d0d078f97d4da6132c`. Its changes were applied to the working tree and extended in `ticket(implement): feat-statement-work-limit`; the pull request itself was not merged, closed or commented on.

`{ workLimit: n }` on `db.eval`, `db.get`, `db.exec` and the prepared-statement methods bounds one execution by the rows it processes. At the first row past the limit it throws `WorkLimitError` (status `INTERRUPT`), and a write is undone. `docs/runtime.md` § Work limit says what is and is not counted.

To make the limit reach constant subqueries, the planner no longer evaluates an expression that reads a relation. It folds only the relation inside, and that is evaluated when first read, under the reading statement's limit. All reads in one execution share one evaluation, which the end of the statement closes.

## Known gaps

- Statements the engine runs itself (foreign-key actions, assertion checks, materialized-view filling and maintenance) and SQL text given to `execution_trace()` or `row_trace()` are not counted. A sandbox must refuse these until `feat-work-limit-counts-engine-issued-statements` (in `plan/`) lands.
- Reading all of a very long constant relation without a limit still exhausts memory: `bug-constant-folded-relation-buffers-every-row` (in `backlog/`).

## Review findings

**Checked:** the implement diff; each counted loop against the loop it stands for (window frames, hash, merge and right joins); the count never going down; the option reaching every entry point; teardown order and errors on both run sites; every hand-built runtime context; the constant-folding change, by running 17 constant-subquery statements on the parent commit and on this one (same results); 38 statement shapes written to escape the limit, over 1,500 rows with a limit of 20,000. Of those 38, 28 were stopped, each within 130 ms; 7 finished because their work is small or, for two `create table` statements, not run; 3 use syntax or a function the engine does not have.

**Found and fixed here (minor)**, both in `folded-relation.ts`:

- *A closed evaluation could be taken for a finished one.* A read that continued after its statement had closed the evaluation saw the closed source end, and the rows read so far were then kept as the whole relation for every later execution of the plan. Shown on the class directly; no SQL statement was found that reads after its own teardown. `close()` now stops further reads first, and also waits for a read still opening the source, which it would otherwise have left open. One regression test added, in `relational-const-folding.spec.ts`.
- *A finished relation kept the first execution's whole runtime context alive* (parameters, connections) for as long as the plan was cached. It now keeps only the rows. Confirmed with a weak reference before and after; no test, since it needs a forced garbage collection.

**Comments and docs corrected:** four source comments, four test files and two docs still said a constant scalar subquery folds to a pending literal; only a call of an asynchronous function does now. `docs/runtime.md` now says a prepared statement's first execution can cost more than later ones, because they reuse its folded constants.

**Major findings:** none, so no ticket filed. The uncounted engine-issued statements were already ticketed.

**Tripwires:** one, a `NOTE:` at `readsRelation` in `const-pass.ts`: a constant subquery projected per row is now read once per row (the implementer's measurement, not repeated here).

**Tests:** the implementer's were kept; each "stops …" case names a distinct counted loop.

**Validation, after the fixes:** all 479 engine test files, run in parallel groups, in the default, fork-strict and context-strict modes; every other package's tests; `test:scripts`; engine lint; `typecheck`; `docs:check`; `bench:gate`: all pass. A comment-only edit to `const-pass.ts` followed; lint, compile and the focused tests passed again after it. Not rerun: the repr-strict and columns-strict modes, which passed at implement. Not run: the full `yarn test:store`; only the two constant-subquery logic files were run in store mode.
