description: Cancelling a running statement has no effect while the engine is doing follow-on work for it, such as filling a new stored view or checking a rule at commit, so the caller waits for all of it to finish.
prereq: feat-work-limit-counts-engine-issued-statements
architecture: docs/runtime.md
files:
  - packages/quereus/src/core/statement.ts                             # _iterateRowsRawInternal builds the nested statement's context
  - packages/quereus/src/core/database.ts                              # _statementSignal, _executeSingleStatement
  - packages/quereus/src/core/database-materialized-views-apply.ts     # runScheduler
  - packages/quereus/src/core/database-assertions.ts                   # executeResidualPerTuple
  - packages/quereus/src/runtime/deferred-constraint-queue.ts          # runDeferredRows
  - docs/usage.md                                                      # § Cancelling an In-Flight Query
repro: verified
severity: edge-case
likelihood: normal-use
tradeoffs: On the in-memory module a timer cannot fire during this work anyway, so only hosts with asynchronous storage or a signal raised from inside the statement would notice, and the work limit already bounds it.
----
# An abort signal does not reach statements the engine issues

`{ signal }` is checked by the statement the caller ran and by the batched foreign-key actions. Every other statement the engine runs on its behalf gets a context without the caller's signal. `docs/usage.md` says the checkpoints "cover every long-running streaming or mutating statement".

Measured 2026-12-31. A scalar function `tick` aborts the signal on its tenth call; table `B` has 300 rows.

| statement | result | calls to `tick` |
|---|---|---|
| `select tick(id) from B` | `AbortError` | 10 |
| `create materialized view` over `B cross join B`, filtering with `tick` | completed | 600 |
| `alter table B add constraint c check (tick(v) >= 0)` | completed | 300 |
| an insert that makes an assertion check run over `B cross join B` | completed | 90,601 |

Expected: once the signal fires, this work stops at its next row, the statement fails with `AbortError`, and its changes are undone. Undo work must not be cancelled.

`feat-work-limit-counts-engine-issued-statements` gives the `Database` a record of the running statement's work budget that every nested run reads, and exempts undo from it. The signal could travel the same way. The commit itself needs a decision: whether an abort may still fail a statement while its commit-time checks run.
