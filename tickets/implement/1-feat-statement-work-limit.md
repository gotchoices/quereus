description: Let a program that runs SQL it did not write put an upper limit on how much work one statement may do, so a runaway query is stopped instead of freezing the application. A contributor has already written this; it needs to be brought in and two holes in it closed.
architecture: docs/runtime.md
files:
  - packages/quereus/src/core/database.ts                     # exec, _execBatch*, _executeSingleStatement, eval: pass the limit through
  - packages/quereus/src/core/statement.ts                    # the iterate paths
  - packages/quereus/src/runtime/scheduler.ts                 # withWorkLimit decorates the run hooks
  - packages/quereus/src/runtime/emit/bloom-join.ts           # candidate loop over a hash bucket (l.85-135)
  - packages/quereus/src/runtime/emit/merge-join.ts           # the same residual check (l.306)
  - packages/quereus/src/planner/analysis/const-evaluator.ts  # MaterializingAsyncIterable
  - packages/quereus/test/runtime/fork-contract.spec.ts
  - docs/runtime.md, docs/runtime-parallel.md, docs/usage.md
difficulty: medium
----
# Bring in the per-execution work limit from GitHub pull request #42

The maintainer reported on 2026-12-30 that this blocks its author (Kyle Bateman, `kjeib`), who runs SQL supplied by third-party applications in a sandbox. An `AbortSignal` cannot stop such a statement, because the engine does not return to the event loop while it runs. `{ workLimit }` counts the rows that operators produce and throws `WorkLimitError` past the limit.

## Bring in the change

`git fetch origin pull/42/head` gives one commit, `cb49852b6709a48b27f3c4d0d078f97d4da6132c`, on a base about 200 commits old. Take its changes into the working tree (for example `git diff main...cb49852b6 | git apply --3way`); do not push, merge or close the pull request. The runner makes the commit, so name the author in the handoff ticket: Kyle Bateman, pull request #42.

A trial merge on 2026-12-30 had one conflict, in `Database.exec`: main added `options.outsideTransaction` to the two `_withMutex` calls that the pull request also edits. Keep both: `_execBatchAsTransaction(batch, params, signal, options?.workLimit), options.outsideTransaction`, and the same for `_execBatchAutocommit`. With that resolution the engine compiled, and all engine tests passed except five that failed only because the trial copy held no sibling packages or test loader.

## Close two holes, found by running that trial merge

- **Pairs a join rejects are not counted.** A hash join walks every row of a matching bucket and tests the rest of the join condition itself, so rejected pairs are never an operator's output. `select count(*) from (select id, 1 k from B where id <= N) a join (select id, 1 k from B where id <= N) b on a.k = b.k and a.id + b.id < 0`, limit 50,000, was never stopped: 1.1 s at N = 2,000, 3.6 s at 4,000, 17.7 s at 8,000. Any caller can write this, so it defeats the purpose. Count each candidate pair tested against a residual condition, in the hash join and the merge join. A nested-loop join is stopped correctly today. Look for other operators that loop over buffered rows without producing them (window frames, as-of join, `in` sets, recursive queries) and count those the same way.
- **Work done by statements the engine issues itself is not counted.** `delete from P where id = 1` with 20,000 cascading children completed under a limit of 100. This arm is `feat-work-limit-counts-engine-issued-statements`; here, only state it in `docs/runtime.md` as not yet counted.

## Edge cases & interactions

- No limit given: no added cost per row beyond a check for an absent budget. Verify by inspection and `yarn bench:gate`.
- A left, semi or anti join whose bucket is entirely rejected: stopped too. One test covers the equi-join above; the join kinds share the loop, so inspect them.
- A write that is stopped rolls back; inside an explicit transaction the statement's own changes are undone and the transaction stays usable, as for any other statement error. Verify by a run.
- `exec` with `outsideTransaction` and `workLimit` together. By inspection.
- A folded constant relation now streams, and caches only after one complete pass. A reader that always stops early evaluates it again each time. A trial with an `exists` over a folded relation showed no clear slowdown against main, but the two were timed side by side on a busy machine; measure it once alone. If it is materially slower, keep the streaming and let the evaluation continue from the rows already read.
- `bug-constant-folded-relation-buffers-every-row` (backlog) describes the same buffering. Re-run its reproduction. The pull request still keeps every row it has streamed, so an unlimited full read may still exhaust memory; update or close that ticket by what you see.
- `docs/invariants.md` is at its word cap. Do not add an entry there.

## TODO

- Apply the pull request, resolve `Database.exec`, build.
- Count candidate pairs in both joins, and any other buffered loop found.
- Add a test for the rejected-pair join; keep the pull request's tests, dropping any that repeat each other.
- Update `docs/runtime.md` § Work limit to say what is and is not counted.
- `yarn build`, `yarn lint`, `yarn test`, `yarn docs:check`, `yarn bench:gate`.
