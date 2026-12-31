description: A program that runs SQL it did not write can now set an upper limit on how much work one statement may do, and a runaway query is stopped with an error instead of freezing the application. Most of it was contributed from outside; this ticket brought it in and closed the gaps found in it.
architecture: docs/runtime.md
files:
  - packages/quereus/src/runtime/work-limit.ts                 # WorkBudget, spendWork, limitOutput, WorkLimitError
  - packages/quereus/src/runtime/folded-relation.ts            # new: a folded constant relation, evaluated at run time and resumable
  - packages/quereus/src/runtime/scheduler.ts                  # withWorkLimit wraps every instruction's output
  - packages/quereus/src/runtime/types.ts, packages/quereus/src/runtime/parallel-driver.ts   # workBudget, foldedEvaluations; both shared by forks
  - packages/quereus/src/runtime/emit/bloom-join.ts, packages/quereus/src/runtime/emit/merge-join.ts, packages/quereus/src/runtime/emit/join.ts
  - packages/quereus/src/runtime/emit/window.ts
  - packages/quereus/src/runtime/emit/fanout-lookup-join.ts    # composeOuterRows is now a generator
  - packages/quereus/src/runtime/emit/values.ts
  - packages/quereus/src/planner/analysis/const-pass.ts        # readsRelation: a scalar over a relation is no longer folded
  - packages/quereus/src/planner/analysis/const-evaluator.ts
  - packages/quereus/src/core/database.ts, packages/quereus/src/core/statement.ts
  - packages/quereus/test/work-limit.spec.ts
  - packages/quereus/test/optimizer/relational-const-folding.spec.ts
  - packages/quereus/test/runtime/fork-contract.spec.ts
  - docs/runtime.md, docs/runtime-parallel.md, docs/optimizer-const.md, docs/usage.md
difficulty: medium
----
# Per-execution work limit (GitHub pull request #42)

**Author of the contribution: Kyle Bateman (`kjeib`), pull request #42**, commit `cb49852b6709a48b27f3c4d0d078f97d4da6132c`. Its changes were applied to the working tree and then extended. The pull request itself was not merged, closed or commented on.

`{ workLimit: n }` on `db.eval`, `db.get`, `db.exec` and the prepared-statement methods bounds one execution by the rows it processes. At the first row past the limit it throws `WorkLimitError` (status `INTERRUPT`). `docs/runtime.md` § Work limit says what is and is not counted.

## What differs from the pull request

- **The `Database.exec` conflict** keeps both options: `workLimit` and `outsideTransaction`.
- **Pairs a join rejects are counted**, in the hash join and the merge join. All join kinds share the counted loop. The implement ticket said nested-loop joins were already stopped correctly; `right` and `full` ones were not, because they read their buffered left rows again for each right row. That loop is counted too.
- **Window frames are counted** where a function goes over buffered rows again: adding up a frame, searching for the bounds of a `range` frame, and the sliding `rows` and `range` paths.
- **The fan-out join composes its product row by row** instead of building it all before the first row is counted.
- **A constant subquery inside an expression is stopped.** `where 5 in (select 1 from generate_series(1, 20000000))` was evaluated while planning, under no limit, and ran past 9 s. The constant-folding pass no longer folds an expression that reads a relation; it folds only the relation inside, which is evaluated under the limit when first read.
- **A folded relation resumes.** The pull request made it stream, but a reader that stopped early started it again each time. Reads in one execution now share one evaluation and continue from the rows already read. Both run sites close it when the statement ends.
- **A JSON array is one value.** The pull request counted its elements as rows.

As-of join, `in` sets, key-set semi join, recursive queries, `distinct` and set operations were read and left alone: their work is linear in rows already counted.

## Tests, and what each verifies

`test/work-limit.spec.ts`, from the pull request and rewritten. Each limit is above the cost of reading the table, so the case trips on the work it names.

- Twelve "stops …" cases: a full scan; a subquery run once per row; an endless recursive query; a folded constant relation; a constant subquery in a filter; a hash, a merge and a right join that reject every pair; a window frame added up again per row; the bounds search of a `range` frame; a sliding `rows` frame; a sliding `range` frame.
- "does not count the elements of a JSON array as rows".
- "rolls back a write it stops".
- "limits db.get, db.exec and a prepared statement too": the option reaches every entry point.
- "starts each execution with the whole limit": a prepared statement does not accumulate.
- "refuses a limit that is not a positive integer".

`test/optimizer/relational-const-folding.spec.ts`: "evaluates a relation once when every read stops early, and closes it when the statement ends". `test/runtime/fork-contract.spec.ts`: the two new context fields have a declared sharing policy.

Dropped from the pull request as repeats: a wall-clock "promptly" test, two tests of the unlimited or within-limit case, and a sort and a cross-join case that tripped on the plain scan.

Each `spendWork` call was removed in turn to see its test fail. The two bound searches of a `range` frame, and the two calls on the sliding `range` path, fail a test only when both of the pair are removed.

## Checks run

- `yarn build`, `yarn lint`, `yarn typecheck`, `yarn docs:check`, `yarn bench:gate`: pass.
- All 479 engine test files, run in parallel groups rather than through `yarn test`: 0 failures. The same again in the fork-strict, context-strict, repr-strict and columns-strict modes: 0 failures. Every other package's tests and `yarn test:scripts`: pass.
- **Not run:** `yarn test:store`.
- By a run: a write stopped inside `begin` left the transaction usable and only the other rows were committed; `exec` was stopped with `transaction: true` and with `outsideTransaction`.
- Cost with no limit, joins of rejected pairs, with and without the new check, three alternating runs in ms: hash 491/494/518 with, 508/506/512 without; right 452/416/477 and 464/471/480; merge 717/670/690 and 662/652/666. Hash, right and window showed no difference beyond noise; merge was about 1–8 % slower.

## Known gaps

- **Statements the engine runs itself are not counted**: foreign-key actions, assertion checks, filling and maintaining a materialized view. Neither is SQL text given to `execution_trace()` or `row_trace()`. `create materialized view` and `execution_trace()` each let any SQL text run a query of any size without a limit, so a sandbox has to refuse them until `feat-work-limit-counts-engine-issued-statements` lands. The measurements are in that ticket.
- **Reading all of a very long folded relation still exhausts memory** when no limit is set. Reading only its first rows no longer does. `bug-constant-folded-relation-buffers-every-row` was rewritten to what remains.
- **A literal scalar subquery evaluated once per row is slower**: `(select 1)` projected over 100,000 rows took 636 ms against 435 ms on main, because it is no longer reduced to its value while planning. The other shapes measured were about equal to main or faster.
- **Contexts built by hand elsewhere** (deferred constraints, assertion checks, view maintenance) have no `foldedEvaluations`, so there a folded relation whose reads stop early is evaluated again on each read. Results are the same.
- The fan-out join change has no work-limit test of its own; its existing tests cover the results.
- The count follows the plan, so the same statement can cost a different amount after statistics or the engine version change. This is documented.

## Worth a close look

- `FoldedEvaluation` in `folded-relation.ts`: overlapping reads of one evaluation (a self join), an error partway through, and closing while paused.
- `readsRelation` in `const-pass.ts`: whether any rule relied on a constant subquery having been reduced to a literal. Comments in five planner files that described such literals were updated.
